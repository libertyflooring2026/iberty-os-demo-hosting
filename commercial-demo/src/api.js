'use strict';
const crypto = require('crypto');
const store = require('./store');
const territory = require('./territory');
const access = require('./access');
const lic = require('./licensing');
const prompts = require('./prompts');

const DAY = 86400000;
// hosted (QR) demo: no website link unless one is configured; on the laptop, the website runs next to the demo
const PUBLIC_SITE_URL = process.env.DEMO_HOSTED === '1' ? (process.env.DEMO_PUBLIC_SITE_URL || '') : (process.env.DEMO_PUBLIC_SITE_URL || 'http://127.0.0.1:4700');
const OS_URL = process.env.DEMO_OS_URL || 'http://127.0.0.1:4601';
let research = null; try { research = require('../../commercial-site/src/research'); } catch (e) { /* website folder not present */ }
const TOPICS = ['General discussion', 'Sales & marketing', 'Installation & operations', 'Products & manufacturers', 'Industry trends', 'Liberty OS help', 'Feature requests', 'Innovation showcases', 'Business leadership', 'Retailer achievements'];
const INNOVATION_CATEGORIES = ['Quoting', 'Sales & marketing', 'Installation & operations', 'Showroom', 'Commercial', 'Data integrity', 'Scheduling', 'Finance & reporting'];
const SHARING = ['PRIVATE', 'TERRITORY_PROTECTED', 'SHARE_WITH_ALL'];
const VISIBILITY = ['ALL', 'TERRITORY', 'SELECTED', 'DRAFT'];
const REACTIONS = ['like', 'insightful', 'helpful'];
const PLAN_PRICES = { 'network-50': 19900, 'network-100': 29900, 'network-200': 49900 };
const COMPLIMENTARY_ADDON = { 'network-50': 0, 'network-100': 10000, 'network-200': 30000 };
const CREDIT_TIERS = { recognition: { label: 'Approved contributor recognition', cents: 0 }, valuable: { label: 'Valuable contribution', cents: 2500 }, high_impact: { label: 'High-impact contribution', cents: 10000 }, exceptional: { label: 'Exceptional contribution (up to one month)', cents: null } };
const ATTRIBUTIONS = ['core_defect', 'retailer_customization', 'innovation_defect', 'compatibility_conflict', 'external_service', 'undetermined'];
// Community safeguard: content that looks like coordinating competitive conduct is held for review.
const ANTITRUST = /\b(agree|agreed|coordinate|fix|set|align)\b[^.]{0,40}\b(price|prices|pricing|rates?|wages?|pay|bids?|bidding)\b|\bboycott\b|\b(divide|split|allocate|carve up)\b[^.]{0,40}\b(customers?|territor(y|ies)|markets?|builders?)\b|\bstay out of (my|our) (market|area|territory)\b/i;

class HttpError extends Error { constructor(status, code, msg) { super(msg || code); this.status = status; this.code = code; } }
const notFound = function () { return new HttpError(404, 'not_found', 'Not found'); };

function id(prefix) { return prefix + '_' + crypto.randomBytes(5).toString('hex'); }
function clean(s, max) { return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max || 500); }
function cleanMulti(s, max) { return String(s == null ? '' : s).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max || 4000); }

// ---------- actor ----------
function resolveActor(state, actorId) {
  if (actorId === 'hq') return { kind: 'hq', id: 'hq', name: 'Liberty OS Headquarters' };
  const d = state.retailers.find(function (x) { return x.id === actorId; });
  if (d) return { kind: 'retailer', id: d.id, name: d.name, retailer: d };
  return { kind: 'public', id: 'public', name: 'Website visitor' };
}
function requireRetailer(actor, opts) {
  if (actor.kind !== 'retailer') throw new HttpError(403, 'retailer_only', 'Sign in as a retailer to use this.');
  if (opts && opts.withRecords && actor.retailer.profileOnly) throw new HttpError(403, 'profile_only', 'This founding-retailer profile has no business records in the demo.');
}
function requireHQ(actor) { if (actor.kind !== 'hq') throw new HttpError(403, 'hq_only', 'Headquarters only.'); }

function licenseFor(state, retailerId) { return state.licenses.filter(function (l) { return l.retailerId === retailerId; }).slice(-1)[0] || null; }
function licenseStatus(state, retailer, now) {
  if (retailer.profileOnly) return { state: 'profile', readOnly: false, message: 'Founding-retailer profile (demo).' };
  const l = licenseFor(state, retailer.id);
  if (!l) return { state: 'invalid', readOnly: true, message: 'No license on file. Records and exports remain available.' };
  // Advance the install's clock high-water mark (offline rollback safeguard).
  if (now > (retailer.clock.highWaterMs || 0)) retailer.clock.highWaterMs = now;
  return lic.status(l.token, state.keys.publicKeyPem, now, retailer.clock, { retailerId: retailer.id, instanceId: retailer.instanceId });
}
function requireWritable(state, actor, now) {
  const st = licenseStatus(state, actor.retailer, now);
  if (st.readOnly) throw new HttpError(423, 'read_only', st.message);
}

function log(state, entry) { state.activity.unshift(Object.assign({ at: new Date().toISOString() }, entry)); state.activity = state.activity.slice(0, 200); }

// ---------- views ----------
function retailerPublic(d) { return { id: d.id, name: d.name, short: d.short, letter: d.letter, city: d.locations[0] && d.locations[0].city, state: d.locations[0] && d.locations[0].state, color: d.color, founding: !!d.founding }; }
function authorOf(state, authorId) {
  if (authorId === 'hq') return { id: 'hq', name: 'Liberty OS Headquarters', short: 'Liberty OS HQ', letter: 'HQ', color: '#1b3461', official: true };
  const d = access.retailerById(state, authorId);
  return d ? retailerPublic(d) : { id: authorId, name: 'Unknown', short: 'Unknown', letter: '?', color: '#777' };
}
function innovationView(state, actor, inv, detail) {
  const v = {
    id: inv.id, name: inv.name, summary: inv.summary, category: inv.category, sharing: inv.sharing, official: !!inv.official,
    owner: authorOf(state, inv.ownerId), mine: actor.kind === 'retailer' && inv.ownerId === actor.id,
    certification: inv.certification.status, installs: inv.installs, rating: inv.rating, ratingCount: inv.ratingCount,
    installed: actor.kind === 'retailer' && (actor.retailer.installedInnovations || []).indexOf(inv.id) !== -1,
    modules: inv.modules, submittedToNetwork: inv.submittedToNetwork !== false,
  };
  if (detail) {
    Object.assign(v, {
      problem: inv.problem, benefits: inv.benefits, files: inv.files, tests: inv.tests, dependencies: inv.dependencies,
      compatibleVersions: inv.compatibleVersions, dbChanges: inv.dbChanges, security: inv.security, rollback: inv.rollback,
      history: inv.history, attachments: inv.attachments, checks: inv.certification.checks, evidence: inv.certification.evidence || {}, certifiedAt: inv.certification.certifiedAt || null,
      touchesFinancialLogic: !!inv.touchesFinancialLogic,
    });
  }
  return v;
}
function postView(state, actor, p, now, withComments) {
  const reactionCounts = {}; REACTIONS.forEach(function (r) { reactionCounts[r] = 0; });
  Object.keys(p.reactions || {}).forEach(function (k) { const t = p.reactions[k]; if (reactionCounts[t] != null) reactionCounts[t]++; });
  const comments = state.comments.filter(function (c) { return c.postId === p.id; });
  const v = {
    id: p.id, title: p.title, body: p.body, topic: p.topic, visibility: p.visibility, status: p.status, createdAt: p.createdAt, editedAt: p.editedAt || null,
    author: authorOf(state, p.authorId), mine: actor.kind === 'retailer' && p.authorId === actor.id,
    reactions: reactionCounts, myReaction: actor.kind === 'retailer' ? (p.reactions || {})[actor.id] || null : null, commentCount: comments.length,
    selected: (p.visibility === 'SELECTED' && (actor.kind === 'hq' || p.authorId === actor.id)) ? p.selected.map(function (sid) { return authorOf(state, sid); }) : undefined,
    reportCount: actor.kind === 'hq' ? (p.reports || []).length : undefined,
  };
  if (withComments) v.comments = comments.sort(function (a, b) { return a.createdAt < b.createdAt ? -1 : 1; }).map(function (c) { return { id: c.id, body: c.body, createdAt: c.createdAt, author: authorOf(state, c.authorId), mine: actor.kind === 'retailer' && c.authorId === actor.id }; });
  return v;
}

// ---------- workspace (retailer business OS) ----------
function workspaceSummary(state, retailer, now) {
  const ops = state.ops[retailer.id];
  const monthStart = new Date(now); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
  const accepted = ops.quotes.filter(function (q) { return q.status === 'Accepted'; });
  const openQ = ops.quotes.filter(function (q) { return ['Sent', 'Viewed', 'Draft'].indexOf(q.status) !== -1; });
  const quotedClients = {}; const wonClients = {};
  ops.quotes.forEach(function (q) { if (q.status !== 'Draft') quotedClients[q.customerId] = 1; if (q.status === 'Accepted') wonClients[q.customerId] = 1; });
  const nQuoted = Object.keys(quotedClients).length, nWon = Object.keys(wonClients).length;
  const verified = ops.jobs.filter(function (j) { return j.costVerified && j.actualCostCents != null; });
  const unverified = ops.jobs.filter(function (j) { return /Completed/.test(j.status) && !j.costVerified; });
  const vRev = verified.reduce(function (s, j) { return s + j.revenueCents; }, 0), vCost = verified.reduce(function (s, j) { return s + j.actualCostCents; }, 0);
  const soldRev = accepted.reduce(function (s, q) { return s + q.priceCents; }, 0), soldCost = accepted.reduce(function (s, q) { return s + q.costCents; }, 0);
  const sellers = {};
  ops.quotes.forEach(function (q) {
    const s = sellers[q.sellerId] || (sellers[q.sellerId] = { name: q.sellerName, quotes: 0, won: 0, soldCents: 0, costCents: 0, clients: {}, wonClients: {} });
    if (q.status !== 'Draft') { s.quotes++; s.clients[q.customerId] = 1; }
    if (q.status === 'Accepted') { s.won++; s.soldCents += q.priceCents; s.costCents += q.costCents; s.wonClients[q.customerId] = 1; }
  });
  return {
    kpis: {
      openQuotes: { count: openQ.length, valueCents: openQ.reduce(function (s, q) { return s + q.priceCents; }, 0) },
      soldCents: soldRev,
      closeRatePct: nQuoted ? Math.round((nWon / nQuoted) * 1000) / 10 : null, closeRateBasis: nWon + ' of ' + nQuoted + ' clients (per client, not per quote)',
      avgTicketCents: accepted.length ? Math.round(soldRev / accepted.length) : null,
      marginSoldPct: soldRev ? Math.round((1 - soldCost / soldRev) * 1000) / 10 : null,
      marginVerifiedPct: vRev ? Math.round((1 - vCost / vRev) * 1000) / 10 : null, marginVerifiedJobs: verified.length, jobsAwaitingCosts: unverified.length,
      arOutstandingCents: ops.jobs.reduce(function (s, j) { return s + (j.balanceCents || 0); }, 0),
      upcomingInstalls: ops.schedule.filter(function (s) { return /Install/.test(s.title); }).length,
    },
    sellers: Object.keys(sellers).map(function (k) { const s = sellers[k]; const nq = Object.keys(s.clients).length, nw = Object.keys(s.wonClients).length; return { name: s.name, quotes: s.quotes, won: s.won, soldCents: s.soldCents, closeRatePct: nq ? Math.round(nw / nq * 1000) / 10 : null, marginPct: s.soldCents ? Math.round((1 - s.costCents / s.soldCents) * 1000) / 10 : null }; }),
    jobProfit: ops.jobs.map(function (j) { return { number: j.number, customerName: j.customerName, status: j.status, revenueCents: j.revenueCents, costCents: j.actualCostCents, marginPct: j.costVerified && j.actualCostCents != null ? Math.round((1 - j.actualCostCents / j.revenueCents) * 1000) / 10 : null, verified: !!j.costVerified }; }),
  };
}

function quoteMath(retailer, product, qty, wastePct, marginPct) {
  // Same structure as the production quote engine: material with waste + labor, priced to margin.
  const laborRate = product.unit === 'SY' ? 650 : 245;
  const materialCents = Math.round(qty * (1 + wastePct / 100) * product.costCents);
  let laborCents = Math.round(qty * laborRate);
  const minKey = product.category === 'Carpet' ? 'carpet' : product.category === 'Tile' ? 'tile' : 'hardSurface';
  const laborMin = retailer.rules.laborMinCents[minKey];
  const laborMinApplied = laborCents < laborMin;
  if (laborMinApplied) laborCents = laborMin;
  const costCents = materialCents + laborCents;
  const priceCents = Math.round(costCents / (1 - marginPct / 100));
  return { materialCents, laborCents, laborMinApplied, costCents, priceCents, marginPct: Math.round((1 - costCents / priceCents) * 1000) / 10 };
}

// ---------- notifications (computed, filtered by access) ----------
function notifications(state, actor, now) {
  const out = [];
  if (actor.kind === 'retailer') {
    const me = actor.retailer;
    const st = licenseStatus(state, me, now);
    if (st.state === 'expiring') out.push({ kind: 'license', at: new Date(now).toISOString(), text: 'Your evaluation ends in ' + st.daysLeft + ' days. Your records stay yours either way.', link: '#/license' });
    if (st.state === 'expired') out.push({ kind: 'license', at: new Date(now).toISOString(), text: 'Your evaluation has ended — the app is read-only. Records and exports stay available.', link: '#/license' });
    if (me.membership.endsAt && territory.membershipActive(me, now)) {
      const days = Math.ceil((new Date(me.membership.endsAt).getTime() - now) / DAY);
      if (days <= 75) out.push({ kind: 'membership', at: new Date(now).toISOString(), text: 'Complimentary Innovation Network membership ends in ' + days + ' days. Nothing is billed without your consent.', link: '#/license' });
    }
    access.visiblePosts(state, actor, now).filter(function (p) { return p.authorId === me.id; }).forEach(function (p) {
      state.comments.filter(function (c) { return c.postId === p.id && c.authorId !== me.id; }).forEach(function (c) {
        out.push({ kind: 'comment', at: c.createdAt, text: authorOf(state, c.authorId).short + ' commented on "' + p.title + '"', link: '#/community/' + p.id });
      });
      Object.keys(p.reactions || {}).filter(function (k) { return k !== me.id; }).forEach(function (k) {
        out.push({ kind: 'reaction', at: p.createdAt, text: authorOf(state, k).short + ' found "' + p.title + '" ' + p.reactions[k], link: '#/community/' + p.id });
      });
    });
    access.visibleInnovations(state, actor, now).filter(function (i) { return i.ownerId !== me.id && i.certification.status === 'certified'; }).slice(0, 4).forEach(function (i) {
      out.push({ kind: 'innovation', at: i.certification.certifiedAt, text: 'Certified innovation available: ' + i.name, link: '#/network/' + i.id });
    });
  } else if (actor.kind === 'hq') {
    state.applications.filter(function (a) { return a.status === 'New'; }).forEach(function (a) { out.push({ kind: 'application', at: a.at, text: 'New founding retailer application: ' + a.businessName, link: '#/hq/applications' }); });
    state.innovations.filter(function (i) { return i.certification.status === 'in_review' || i.certification.status === 'submitted'; }).forEach(function (i) { out.push({ kind: 'certification', at: (i.history.slice(-1)[0] || {}).at, text: 'Awaiting certification: ' + i.name, link: '#/hq/innovations' }); });
    state.moderation.filter(function (m) { return m.status === 'open'; }).forEach(function (m) { out.push({ kind: 'moderation', at: m.at, text: 'Moderation: ' + m.reason + ' — "' + m.title + '"', link: '#/hq/community' }); });
  }
  return out.sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); }).slice(0, 30);
}

// ---------- sanitizer for bug reports ----------
function sanitize(text) {
  return String(text || '')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email removed]')
    .replace(/\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, '[phone removed]')
    .replace(/\$\s?\d[\d,]*(\.\d+)?/g, '[amount removed]')
    .replace(/\b(sk|pk|key|token|secret|password)[-_:= ]+\S+/gi, '[credential removed]')
    .replace(/\b\d{4}[ -]?\d{4}[ -]?\d{4}[ -]?\d{1,4}\b/g, '[number removed]');
}

// ---------- router ----------
function route(method, path, query, body, actorId, ctx) {
  const now = ctx && ctx.now != null ? ctx.now : Date.now();
  const state = store.get();
  const actor = resolveActor(state, actorId);
  let m;

  // ---- demo control ----
  if (method === 'GET' && path === '/api/demo/actors') {
    return { actors: state.retailers.map(function (d) { return Object.assign(retailerPublic(d), { kind: 'retailer', profileOnly: !!d.profileOnly, plan: d.membership.plan, licenseState: licenseStatus(state, d, now).state }); }).concat([{ id: 'hq', kind: 'hq', name: 'Liberty OS Headquarters', short: 'Headquarters', letter: 'HQ', color: '#1b3461' }, { id: 'public', kind: 'public', name: 'Website visitor', short: 'Visitor', letter: 'V', color: '#6b7280' }]) };
  }
  if (method === 'POST' && path === '/api/demo/reset') { store.reset(now); return { ok: true, builtAt: store.get().builtAt }; }
  if (method === 'GET' && path === '/api/me') {
    const out = { actor: { kind: actor.kind, id: actor.id, name: actor.name }, demo: true, publicSiteUrl: PUBLIC_SITE_URL, hosted: process.env.DEMO_HOSTED === '1', osUrl: OS_URL, osPreview: !!(ctx && ctx.osPreview), builtAt: state.builtAt, topics: TOPICS, innovationCategories: INNOVATION_CATEGORIES };
    if (actor.kind === 'retailer') {
      const d = actor.retailer;
      out.retailer = Object.assign(retailerPublic(d), { owner: d.owner, profileOnly: !!d.profileOnly, appVersion: d.appVersion, instanceId: d.instanceId, membership: d.membership, membershipActive: territory.membershipActive(d, now), radius: territory.radiusOf(d), locations: d.locations.map(function (l) { return { label: l.label, verification: l.verification }; }) });
      out.license = licenseStatus(state, d, now); delete out.license.payload;
      store.save();
    }
    return out;
  }

  // ---- workspace ----
  if (path.indexOf('/api/workspace') === 0) {
    requireRetailer(actor, { withRecords: true });
    const d = actor.retailer, ops = state.ops[d.id];
    if (method === 'GET' && path === '/api/workspace') {
      return { retailer: retailerPublic(d), rules: d.rules, pricingSource: d.pricingSource, accountingSystem: d.accountingSystem, summary: workspaceSummary(state, d, now), customers: ops.customers, quotes: ops.quotes.slice().sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; }), jobs: ops.jobs, schedule: ops.schedule, employees: ops.employees, realtors: ops.realtors, catalog: ops.catalog, license: (function () { const s = licenseStatus(state, d, now); delete s.payload; return s; })() };
    }
    if (method === 'GET' && path === '/api/workspace/export') {
      return { exportedAt: new Date(now).toISOString(), retailer: d.name, note: 'Full export of this retailer\'s records (fictional demo data). Available in every license state, including read-only.', records: ops };
    }
    if (method === 'POST' && path === '/api/workspace/customers') {
      requireWritable(state, actor, now);
      const name = clean(body.name, 80);
      if (name.length < 2) throw new HttpError(400, 'name_required', 'Customer name is required.');
      const c = { id: id(d.id + '_c'), name: name, phone: clean(body.phone, 30), email: clean(body.email, 120), address: clean(body.address, 160), source: clean(body.source, 40) || 'Showroom walk-in', createdAt: new Date(now).toISOString(), realtorId: null };
      ops.customers.unshift(c); store.save(); return { customer: c };
    }
    if (method === 'POST' && path === '/api/workspace/quotes') {
      requireWritable(state, actor, now);
      const c = ops.customers.find(function (x) { return x.id === body.customerId; });
      if (!c) throw new HttpError(400, 'customer_required', 'Choose a customer.');
      const p = ops.catalog.find(function (x) { return x.sku === body.sku; });
      if (!p) throw new HttpError(400, 'product_required', 'Choose a product.');
      const qty = Number(body.qty);
      if (!isFinite(qty) || qty <= 0 || qty > 100000) throw new HttpError(400, 'qty_invalid', 'Enter a quantity.');
      const defWaste = p.category === 'Tile' ? d.rules.waste.tile : p.category === 'Carpet' ? 0 : p.category === 'Laminate' ? d.rules.waste.laminate : p.category === 'Hardwood' ? d.rules.waste.hardwood : d.rules.waste.lvp;
      const wastePct = body.wastePct === '' || body.wastePct == null ? defWaste : Number(body.wastePct);
      const marginPct = body.marginPct === '' || body.marginPct == null ? d.rules.targetMarginPct : Number(body.marginPct);
      if (!isFinite(wastePct) || wastePct < 0 || wastePct > 40) throw new HttpError(400, 'waste_invalid', 'Waste must be 0–40%.');
      if (!isFinite(marginPct) || marginPct < 0 || marginPct >= 80) throw new HttpError(400, 'margin_invalid', 'Margin must be 0–79%.');
      const calc = quoteMath(d, p, qty, wastePct, marginPct);
      const seller = ops.employees[0];
      const q = { id: id(d.id + '_q'), number: d.letter + '-' + (ops.nextNumber++), customerId: c.id, customerName: c.name, product: p.name, sku: p.sku, qty: qty, unit: p.unit, wastePct: wastePct, status: 'Draft', priceCents: calc.priceCents, costCents: calc.costCents, marginPct: calc.marginPct, laborMinApplied: calc.laborMinApplied, sellerId: seller.id, sellerName: seller.name, createdAt: new Date(now).toISOString() };
      ops.quotes.unshift(q); store.save(); return { quote: q, calc: calc };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/workspace\/quotes\/([\w-]+)\/status$/))) {
      requireWritable(state, actor, now);
      const q = ops.quotes.find(function (x) { return x.id === m[1]; });
      if (!q) throw notFound();
      const s = clean(body.status, 20);
      if (['Draft', 'Sent', 'Viewed', 'Accepted', 'Declined'].indexOf(s) === -1) throw new HttpError(400, 'status_invalid');
      q.status = s; store.save(); return { quote: q };
    }
    throw notFound();
  }

  // ---- licensing ----
  if (method === 'GET' && path === '/api/license') {
    requireRetailer(actor, { withRecords: true });
    const d = actor.retailer, l = licenseFor(state, d.id), st = licenseStatus(state, d, now);
    store.save();
    return {
      status: { state: st.state, readOnly: st.readOnly, daysLeft: st.daysLeft, message: st.message, clockWarning: st.clockWarning },
      license: st.payload || null, tokenPreview: l ? l.token.slice(0, 32) + '…' + l.token.slice(-16) : null,
      verification: 'Verified offline with the Liberty OS public key shipped in this install. No licensing server is contacted.',
      history: state.licenses.filter(function (x) { return x.retailerId === d.id; }).map(function (x) { const p = lic.verify(x.token, state.keys.publicKeyPem) || {}; return { id: x.id, type: p.type, issuedAt: p.issuedAt, expiresAt: p.expiresAt }; }),
      transactions: state.transactions.filter(function (t) { return t.retailerId === d.id; }),
      membership: Object.assign({}, d.membership, { active: territory.membershipActive(d, now), radius: territory.radiusOf(d), monthlyCents: PLAN_PRICES[d.membership.plan], complimentaryAddOnCents: COMPLIMENTARY_ADDON[d.membership.plan] }),
      plans: Object.keys(PLAN_PRICES).map(function (k) { return { plan: k, radius: territory.PLAN_RADII[k], monthlyCents: PLAN_PRICES[k], complimentaryAddOnCents: COMPLIMENTARY_ADDON[k] }; }),
      purchasePriceCents: 1499500,
    };
  }
  if (method === 'POST' && path === '/api/license/purchase') {
    requireRetailer(actor, { withRecords: true });
    if (body.confirmSimulated !== true) throw new HttpError(400, 'confirm_required', 'Confirm this is a simulated purchase.');
    return convertToPerpetual(state, actor.retailer, now, 'Retailer (simulated checkout)');
  }
  if (method === 'POST' && path === '/api/membership/plan') {
    requireRetailer(actor, { withRecords: true });
    const d = actor.retailer, plan = clean(body.plan, 20);
    if (!PLAN_PRICES[plan]) throw new HttpError(400, 'plan_invalid');
    if (body.consent !== true) throw new HttpError(400, 'consent_required', 'Explicit consent is required for any plan change. Nothing is billed automatically.');
    d.membership.plan = plan; store.save();
    log(state, { kind: 'membership', text: d.short + ' changed territory plan to ' + territory.PLAN_RADII[plan] + ' miles (simulated, no billing)' });
    return { membership: d.membership };
  }

  // ---- territory ----
  if (method === 'GET' && path === '/api/territory/calc') return territory.calculate(query.a, query.b, query.d);
  if (method === 'GET' && path === '/api/territory') {
    if (actor.kind === 'retailer') {
      const d = actor.retailer;
      return { me: { name: d.name, plan: d.membership.plan, radius: territory.radiusOf(d), membershipActive: territory.membershipActive(d, now), locations: d.locations.map(function (l) { return { label: l.label, verification: l.verification }; }) }, plans: Object.keys(PLAN_PRICES).map(function (k) { return { plan: k, radius: territory.PLAN_RADII[k], monthlyCents: PLAN_PRICES[k] }; }) };
    }
    requireHQ(actor);
    const members = state.retailers;
    return {
      retailers: members.map(function (d) { return Object.assign(retailerPublic(d), { plan: d.membership.plan, radius: territory.radiusOf(d), membershipStatus: d.membership.status, membershipActive: territory.membershipActive(d, now), locations: d.locations }); }),
      matrix: members.map(function (a) { return members.map(function (b) { if (a.id === b.id) return null; const e = territory.eligibility(a, b, now); return { origin: a.id, receiver: b.id, allowed: e.allowed, reason: e.reason, separationMiles: e.separationMiles != null ? e.separationMiles : null, requiredMiles: e.requiredMiles != null ? e.requiredMiles : null }; }); }),
    };
  }

  // ---- innovations ----
  if (method === 'GET' && path === '/api/innovations') {
    let list = access.visibleInnovations(state, actor, now);
    if (query.category) list = list.filter(function (i) { return i.category === query.category; });
    if (query.sharing) list = list.filter(function (i) { return i.sharing === query.sharing; });
    if (query.mine === '1' && actor.kind === 'retailer') list = list.filter(function (i) { return i.ownerId === actor.id; });
    if (query.q) { const q = String(query.q).toLowerCase(); list = list.filter(function (i) { return (i.name + ' ' + i.summary + ' ' + i.problem).toLowerCase().indexOf(q) !== -1; }); }
    return { innovations: list.map(function (i) { return innovationView(state, actor, i, false); }), memberActive: actor.kind === 'retailer' ? territory.membershipActive(actor.retailer, now) : actor.kind === 'hq' };
  }
  if ((m = path.match(/^\/api\/innovations\/([\w-]+)(\/.*)?$/))) {
    const inv = state.innovations.find(function (i) { return i.id === m[1]; });
    const sub = m[2] || '';
    if (method === 'GET' && !sub) { if (!access.canSeeInnovation(state, actor, inv, now)) throw notFound(); return { innovation: innovationView(state, actor, inv, true) }; }
    if (method === 'GET' && /^\/screenshot\/\d$/.test(sub)) { if (!access.canSeeInnovation(state, actor, inv, now)) throw notFound(); return { __svg: screenshotSvg(inv, Number(sub.slice(-1))) }; }
    if (method === 'POST' && sub === '/install-prompt') {
      requireRetailer(actor, { withRecords: true });
      if (!access.canSeeInnovation(state, actor, inv, now)) throw notFound();
      return prompts.installPrompt(actor.retailer, inv);
    }
    throw notFound();
  }
  if (method === 'POST' && path === '/api/innovations') {
    requireRetailer(actor, { withRecords: true });
    requireWritable(state, actor, now);
    const sharing = clean(body.sharing, 30);
    if (SHARING.indexOf(sharing) === -1) throw new HttpError(400, 'sharing_required', 'Choose a sharing classification.');
    const name = clean(body.name, 90), summary = clean(body.summary, 300), problem = clean(body.problem, 600);
    if (name.length < 4 || summary.length < 10 || problem.length < 10) throw new HttpError(400, 'fields_required', 'Name, description and the business problem are required.');
    if (sharing !== 'PRIVATE' && body.authorizeSubmission !== true) throw new HttpError(400, 'authorization_required', 'Authorize submission and the reuse rights for this classification.');
    const dup = state.innovations.find(function (i) { return i.ownerId === actor.id && i.name.toLowerCase() === name.toLowerCase(); });
    if (dup) throw new HttpError(409, 'duplicate', 'You already have an innovation with this name.');
    const inv = {
      id: id('inv'), ownerId: actor.id, sharing: sharing, category: INNOVATION_CATEGORIES.indexOf(body.category) !== -1 ? body.category : 'Quoting',
      name: name, summary: summary, problem: problem, benefits: String(body.benefits || '').split('\n').map(function (s) { return clean(s, 160); }).filter(Boolean).slice(0, 8),
      modules: String(body.modules || '').split(',').map(function (s) { return clean(s, 40).toLowerCase(); }).filter(Boolean).slice(0, 8), files: [], tests: [],
      dependencies: clean(body.dependencies, 200) || 'None declared', compatibleVersions: '>=' + actor.retailer.appVersion.replace(/-.*/, ''), dbChanges: clean(body.dbChanges, 300) || 'None declared',
      security: clean(body.security, 300) || 'Not yet reviewed', rollback: clean(body.rollback, 300) || 'Not yet documented', attachments: 0, installs: 0, rating: null, ratingCount: 0,
      submittedToNetwork: sharing !== 'PRIVATE',
      certification: { status: sharing === 'PRIVATE' ? 'not_submitted' : 'submitted', checks: {} },
      history: [{ at: new Date(now).toISOString(), by: actor.retailer.name, note: sharing === 'PRIVATE' ? 'Saved privately on this install — not uploaded' : 'Submitted to the network — not certified' }],
    };
    state.innovations.push(inv);
    if (sharing !== 'PRIVATE') log(state, { kind: 'innovation', text: actor.retailer.short + ' submitted "' + name + '" (' + sharing + ')' });
    store.save();
    return { innovation: innovationView(state, actor, inv, true) };
  }

  // ---- community ----
  if (method === 'GET' && path === '/api/posts') {
    let list = access.visiblePosts(state, actor, now).filter(function (p) { return p.status !== 'removed' || actor.kind === 'hq'; });
    if (query.topic) list = list.filter(function (p) { return p.topic === query.topic; });
    if (query.q) { const q = String(query.q).toLowerCase(); list = list.filter(function (p) { return (p.title + ' ' + p.body).toLowerCase().indexOf(q) !== -1 || access.visibleComments(state, actor, p, now).some(function (c) { return c.body.toLowerCase().indexOf(q) !== -1; }); }); }
    list.sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; });
    return { posts: list.map(function (p) { return postView(state, actor, p, now, false); }), memberActive: actor.kind === 'retailer' ? territory.membershipActive(actor.retailer, now) : actor.kind === 'hq' };
  }
  if (method === 'POST' && path === '/api/posts') {
    requireRetailer(actor);
    if (!territory.membershipActive(actor.retailer, now)) throw new HttpError(403, 'membership_required', 'The retailer community is part of Innovation Network membership.');
    const title = clean(body.title, 140), text = cleanMulti(body.body, 4000), topic = TOPICS.indexOf(body.topic) !== -1 ? body.topic : 'General discussion';
    const visibility = VISIBILITY.indexOf(body.visibility) !== -1 ? body.visibility : 'ALL';
    if (title.length < 3 || text.length < 3) throw new HttpError(400, 'fields_required', 'Add a title and a message.');
    let selected = [];
    if (visibility === 'SELECTED') {
      selected = (Array.isArray(body.selected) ? body.selected : []).filter(function (x) { return typeof x === 'string' && x !== actor.id && access.retailerById(state, x); }).slice(0, 20);
      if (!selected.length) throw new HttpError(400, 'selected_required', 'Choose at least one retailer.');
      const conflicts = access.selectedSharingConflicts(state, actor.retailer, selected, now);
      if (conflicts.length && body.acknowledgeTerritory !== true) throw new HttpError(409, 'territory_acknowledgement_required', 'One or more selected retailers are inside your protected territory. Confirm you want to share with them explicitly.');
    }
    const held = ANTITRUST.test(title + ' ' + text);
    const p = { id: id('post'), authorId: actor.id, topic: topic, visibility: visibility, selected: selected, title: title, body: text, reactions: {}, reports: [], status: held ? 'held' : 'published', createdAt: new Date(now).toISOString() };
    state.posts.push(p);
    if (held) state.moderation.unshift({ id: id('mod'), postId: p.id, title: title, reason: 'Possible coordination of competitive conduct (auto-hold)', status: 'open', at: p.createdAt });
    store.save();
    return { post: postView(state, actor, p, now, true), held: held };
  }
  if (method === 'GET' && path === '/api/community/summary') {
    // Extractive "AI summary" built ONLY from posts this actor may see (prototype).
    const list = access.visiblePosts(state, actor, now).filter(function (p) { return p.status === 'published' && p.visibility !== 'DRAFT'; }).sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; }).slice(0, 6);
    const byTopic = {}; list.forEach(function (p) { byTopic[p.topic] = (byTopic[p.topic] || 0) + 1 + state.comments.filter(function (c) { return c.postId === p.id; }).length; });
    return { prototype: true, basis: 'Built only from ' + list.length + ' discussions you are allowed to see.', topTopics: Object.keys(byTopic).sort(function (a, b) { return byTopic[b] - byTopic[a]; }).slice(0, 3), highlights: list.slice(0, 4).map(function (p) { return { id: p.id, title: p.title, author: authorOf(state, p.authorId).short, comments: state.comments.filter(function (c) { return c.postId === p.id; }).length }; }) };
  }
  if ((m = path.match(/^\/api\/posts\/([\w-]+)(\/[a-z]+)?$/))) {
    const p = state.posts.find(function (x) { return x.id === m[1]; });
    const sub = m[2] || '';
    if (!access.canSeePost(state, actor, p, now)) throw notFound();
    if (method === 'GET' && !sub) return { post: postView(state, actor, p, now, true) };
    requireRetailer(actor);
    if (!territory.membershipActive(actor.retailer, now)) throw new HttpError(403, 'membership_required');
    if (method === 'POST' && sub === '/comments') {
      const text = cleanMulti(body.body, 2000); if (text.length < 1) throw new HttpError(400, 'body_required');
      const c = { id: id('cm'), postId: p.id, authorId: actor.id, body: text, createdAt: new Date(now).toISOString() };
      state.comments.push(c);
      if (ANTITRUST.test(text)) state.moderation.unshift({ id: id('mod'), postId: p.id, commentId: c.id, title: p.title, reason: 'Comment flagged: possible coordination of competitive conduct', status: 'open', at: c.createdAt });
      store.save(); return { post: postView(state, actor, p, now, true) };
    }
    if (method === 'POST' && sub === '/react') {
      const t = clean(body.type, 20);
      if (t && REACTIONS.indexOf(t) === -1) throw new HttpError(400, 'reaction_invalid');
      if (!t || p.reactions[actor.id] === t) delete p.reactions[actor.id]; else p.reactions[actor.id] = t;
      store.save(); return { post: postView(state, actor, p, now, false) };
    }
    if (method === 'POST' && sub === '/report') {
      const reason = clean(body.reason, 200) || 'Reported by member';
      if ((p.reports || []).some(function (r) { return r.by === actor.id; })) throw new HttpError(409, 'already_reported', 'You already reported this post.');
      p.reports.push({ by: actor.id, reason: reason, at: new Date(now).toISOString() });
      state.moderation.unshift({ id: id('mod'), postId: p.id, title: p.title, reason: 'Member report: ' + reason, status: 'open', at: new Date(now).toISOString() });
      store.save(); return { ok: true };
    }
    if (method === 'PATCH' && !sub) {
      if (p.authorId !== actor.id) throw new HttpError(403, 'author_only', 'Only the author can edit this post.');
      const title = clean(body.title, 140), text = cleanMulti(body.body, 4000);
      if (title.length < 3 || text.length < 3) throw new HttpError(400, 'fields_required');
      p.title = title; p.body = text; p.editedAt = new Date(now).toISOString();
      if (ANTITRUST.test(title + ' ' + text) && p.status === 'published') { p.status = 'held'; state.moderation.unshift({ id: id('mod'), postId: p.id, title: title, reason: 'Edited post flagged: possible coordination of competitive conduct', status: 'open', at: p.editedAt }); }
      store.save(); return { post: postView(state, actor, p, now, true) };
    }
    if (method === 'DELETE' && !sub) {
      if (p.authorId !== actor.id) throw new HttpError(403, 'author_only', 'Only the author can delete this post.');
      state.posts = state.posts.filter(function (x) { return x.id !== p.id; });
      state.comments = state.comments.filter(function (c) { return c.postId !== p.id; });
      store.save(); return { ok: true };
    }
    throw notFound();
  }

  // ---- search + notifications ----
  if (method === 'GET' && path === '/api/search') {
    const q = String(query.q || '').toLowerCase().trim();
    if (q.length < 2) return { results: [] };
    const res = [];
    access.visibleInnovations(state, actor, now).forEach(function (i) { if ((i.name + ' ' + i.summary + ' ' + i.problem).toLowerCase().indexOf(q) !== -1) res.push({ type: 'innovation', id: i.id, title: i.name, snippet: i.summary, link: '#/network/' + i.id }); });
    access.visiblePosts(state, actor, now).forEach(function (p) {
      const hitC = access.visibleComments(state, actor, p, now).filter(function (c) { return c.body.toLowerCase().indexOf(q) !== -1; });
      if ((p.title + ' ' + p.body).toLowerCase().indexOf(q) !== -1 || hitC.length) res.push({ type: 'post', id: p.id, title: p.title, snippet: (hitC[0] ? hitC[0].body : p.body).slice(0, 160), link: '#/community/' + p.id });
    });
    if (actor.kind === 'retailer' && !actor.retailer.profileOnly) {
      state.ops[actor.id].customers.forEach(function (c) { if (c.name.toLowerCase().indexOf(q) !== -1) res.push({ type: 'customer', id: c.id, title: c.name, snippet: c.address, link: '#/os/customers' }); });
    }
    return { results: res.slice(0, 40) };
  }
  if (method === 'GET' && path === '/api/notifications') return { notifications: notifications(state, actor, now) };

  // ---- AI Maintenance Center ----
  if (method === 'POST' && path === '/api/ai/prompt') {
    requireRetailer(actor, { withRecords: true });
    const kind = clean(body.kind, 20), d = actor.retailer, input = body.input || {};
    const clip = function (o) { const r = {}; Object.keys(o || {}).slice(0, 4).forEach(function (k) { r[k] = cleanMulti(o[k], 1500); }); return r; };
    if (kind === 'feature') return { prompt: prompts.featurePrompt(d, clip(input)) };
    if (kind === 'customization') return { prompt: prompts.customizationPrompt(d, clip(input)) };
    if (kind === 'bug') return { prompt: prompts.bugPrompt(d, clip(input)) };
    throw new HttpError(400, 'kind_invalid');
  }
  if (method === 'GET' && path === '/api/ai/overview') {
    requireRetailer(actor, { withRecords: true });
    const d = actor.retailer, ops = state.ops[d.id];
    const checks = [];
    const awaiting = ops.jobs.filter(function (j) { return /Completed/.test(j.status) && !j.costVerified; });
    checks.push({ name: 'Completed jobs have verified costs', status: awaiting.length ? 'attention' : 'ok', detail: awaiting.length ? awaiting.length + ' completed job(s) have no verified cost yet; their margin shows "Insufficient Data".' : 'Every completed job has verified costs.' });
    const low = ops.quotes.filter(function (q) { return q.status !== 'Declined' && q.marginPct < d.rules.targetMarginPct - 5; });
    checks.push({ name: 'Quotes below target margin', status: low.length ? 'attention' : 'ok', detail: low.length ? low.length + ' open or sold quote(s) are more than 5 points under the ' + d.rules.targetMarginPct + '% target.' : 'All quotes are within 5 points of target.' });
    const st = licenseStatus(state, d, now);
    checks.push({ name: 'License verifies offline', status: st.state === 'invalid' ? 'attention' : 'ok', detail: st.message });
    checks.push({ name: 'Customizations recorded with provenance', status: 'ok', detail: (d.customizations || []).length + ' customization(s) recorded; each lists files and date.' });
    return {
      install: { version: d.appVersion, instanceId: d.instanceId, release: 'Liberty OS ' + d.appVersion + ' (official)', pricingSource: d.pricingSource, accountingSystem: d.accountingSystem },
      provenance: [{ date: (state.builtAt || '').slice(0, 10), kind: 'Official release', title: 'Liberty OS ' + d.appVersion, files: [] }]
        .concat((d.installedInnovations || []).map(function (iid) { const inv = state.innovations.find(function (i) { return i.id === iid; }); return { date: '', kind: 'Innovation Network install', title: inv ? inv.name : iid, files: inv ? inv.files : [] }; }))
        .concat((d.customizations || []).map(function (c) { return { date: c.date, kind: 'Retailer customization', title: c.title, files: c.files }; })),
      healthChecks: checks,
      capabilities: [
        { name: 'Generate development prompts', status: 'demo-ready' }, { name: 'Run system health checks', status: 'prototype' },
        { name: 'Review customization history', status: 'demo-ready' }, { name: 'Backup (export all records)', status: 'demo-ready' },
        { name: 'Restore from backup', status: 'planned' }, { name: 'Undo recent changes', status: 'planned' },
        { name: 'Install innovations', status: 'prompt only — a person runs it' }, { name: 'Synchronize AI knowledge', status: 'planned' },
      ],
    };
  }
  if (method === 'POST' && path === '/api/bugs/preview') {
    requireRetailer(actor, { withRecords: true });
    return { preview: { title: sanitize(clean(body.title, 140)), description: sanitize(cleanMulti(body.description, 3000)), module: clean(body.module, 40), appVersion: actor.retailer.appVersion, customizations: (actor.retailer.customizations || []).map(function (c) { return c.title; }), included: 'Title, description (sanitized), module, app version, customization titles. NOT included: source code, customer/employee/financial records, credentials.' } };
  }
  if (method === 'POST' && path === '/api/bugs') {
    requireRetailer(actor, { withRecords: true });
    if (body.approved !== true) throw new HttpError(400, 'approval_required', 'Review and approve the sanitized report before it is sent.');
    const title = sanitize(clean(body.title, 140)); if (title.length < 4) throw new HttpError(400, 'title_required');
    const b = { id: id('bug'), retailerId: actor.id, title: title, module: clean(body.module, 40), summary: sanitize(cleanMulti(body.description, 3000)), status: 'New', attribution: 'undetermined', evidence: '', sanitized: true, at: new Date(now).toISOString() };
    state.bugs.unshift(b); store.save(); return { bug: b };
  }

  // ---- founding retailer applications are NOT taken by the demo ----
  // Real applications go to the separate Liberty OS website (commercial-site/), which stores them
  // persistently and never resets. The demo only shows clearly labelled fictional samples.
  if (path === '/api/applications') throw new HttpError(410, 'moved', 'Applications are taken on the Liberty OS website, not in the demo.');

  // ---- headquarters ----
  if (path.indexOf('/api/hq/') === 0) {
    requireHQ(actor);
    if (method === 'GET' && path === '/api/hq/overview') {
      const retailers = state.retailers.map(function (d) {
        const st = licenseStatus(state, d, now);
        return Object.assign(retailerPublic(d), { profileOnly: !!d.profileOnly, owner: d.owner, employees: d.employees, revenueRange: d.revenueRange, plan: d.membership.plan, radius: territory.radiusOf(d), membership: d.membership, membershipActive: territory.membershipActive(d, now), licenseState: st.state, daysLeft: st.daysLeft, appVersion: d.appVersion, instanceId: d.instanceId, locationVerification: d.locations.map(function (l) { return l.verification; }), credits: d.credits, customizationCount: (d.customizations || []).length });
      });
      const mrrCents = state.retailers.reduce(function (s, d) { return s + (d.membership.status === 'active' && territory.membershipActive(d, now) ? PLAN_PRICES[d.membership.plan] : 0); }, 0);
      return {
        note: 'Headquarters sees licensing, membership, network and community data only. Retailer business records (customers, quotes, jobs, money) are not available to headquarters.',
        retailers: retailers, applications: state.applications,
        innovations: state.innovations.filter(function (i) { return i.submittedToNetwork !== false; }).map(function (i) { return Object.assign(innovationView(state, actor, i, true), { certificationStatus: i.certification.status }); }),
        moderation: state.moderation, bugs: state.bugs.map(function (b) { return Object.assign({}, b, { retailer: authorOf(state, b.retailerId).short }); }),
        transactions: state.transactions, activity: state.activity.slice(0, 30), creditTiers: CREDIT_TIERS, attributions: ATTRIBUTIONS,
        metrics: {
          retailers: state.retailers.filter(function (d) { return !d.profileOnly; }).length, evaluations: retailers.filter(function (d) { return ['active', 'expiring'].indexOf(d.licenseState) !== -1; }).length,
          expiring: retailers.filter(function (d) { return d.licenseState === 'expiring'; }).length, expired: retailers.filter(function (d) { return d.licenseState === 'expired'; }).length,
          perpetual: retailers.filter(function (d) { return d.licenseState === 'permanent'; }).length, members: state.retailers.filter(function (d) { return territory.membershipActive(d, now); }).length,
          paidMrrCents: mrrCents, licenseRevenueCents: state.transactions.filter(function (t) { return t.kind === 'perpetual_purchase'; }).reduce(function (s, t) { return s + t.amountCents; }, 0),
          applications: state.applications.length, posts: state.posts.filter(function (p) { return p.status === 'published'; }).length, comments: state.comments.length,
          pendingCertification: state.innovations.filter(function (i) { return ['submitted', 'in_review'].indexOf(i.certification.status) !== -1; }).length,
          openModeration: state.moderation.filter(function (x) { return x.status === 'open'; }).length, openBugs: state.bugs.filter(function (b) { return !/Fixed|Closed/.test(b.status); }).length,
        },
      };
    }
    if (method === 'GET' && path === '/api/hq/research') {
      if (!research) return { unavailable: true };
      return Object.assign(research.summary(state.applications.map(function (x) { return Object.assign({ ref: x.id }, x); }), state.sampleSurveys || []), { sample: true, sampleNote: 'FICTIONAL SAMPLE RESPONSES for the demonstration. Real responses are stored only on the Liberty OS website and seen only in its secure admin.' });
    }
    if (method === 'POST' && (m = path.match(/^\/api\/hq\/licenses\/([\w-]+)\/extend$/))) {
      const d = access.retailerById(state, m[1]); if (!d || d.profileOnly) throw notFound();
      const days = parseInt(body.days, 10); if (!(days >= 1 && days <= 90)) throw new HttpError(400, 'days_invalid', 'Extend by 1–90 days.');
      const reason = clean(body.reason, 200); if (reason.length < 3) throw new HttpError(400, 'reason_required', 'Give a reason for the extension.');
      const cur = lic.verify(licenseFor(state, d.id).token, state.keys.publicKeyPem);
      if (!cur || cur.type !== 'evaluation') throw new HttpError(409, 'not_evaluation', 'Only evaluation licenses can be extended.');
      const base = Math.max(new Date(cur.expiresAt).getTime(), now);
      const payload = lic.evaluationPayload({ licenseId: id('lic'), retailerId: d.id, instanceId: d.instanceId, issuedAt: now, startsAt: cur.startsAt, expiresAt: base + days * DAY, extensions: (cur.extensions || []).concat([{ days: days, reason: reason, at: new Date(now).toISOString() }]) });
      state.licenses.push({ id: payload.licenseId, retailerId: d.id, token: lic.sign(payload, store.hqPrivateKey()), issuedAt: payload.issuedAt });
      if (d.membership.status === 'lapsed') { d.membership.status = 'complimentary'; d.membership.endsAt = null; d.membership.basis = 'Founding retailer evaluation (extended)'; }
      log(state, { kind: 'license', text: 'Extended ' + d.short + ' evaluation by ' + days + ' days — ' + reason });
      store.save(); return { ok: true, expiresAt: payload.expiresAt };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/hq\/licenses\/([\w-]+)\/convert$/))) {
      const d = access.retailerById(state, m[1]); if (!d || d.profileOnly) throw notFound();
      return convertToPerpetual(state, d, now, 'Headquarters');
    }
    if (method === 'POST' && (m = path.match(/^\/api\/hq\/memberships\/([\w-]+)$/))) {
      const d = access.retailerById(state, m[1]); if (!d) throw notFound();
      const s = clean(body.status, 20);
      if (['active', 'complimentary', 'cancelled'].indexOf(s) === -1) throw new HttpError(400, 'status_invalid');
      d.membership.status = s; if (s === 'cancelled') d.membership.endsAt = new Date(now).toISOString(); else if (s === 'complimentary' && d.membership.endsAt && new Date(d.membership.endsAt).getTime() <= now) d.membership.endsAt = new Date(now + 90 * DAY).toISOString();
      log(state, { kind: 'membership', text: d.short + ' membership → ' + s + ' (license unaffected)' });
      store.save(); return { membership: d.membership };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/hq\/innovations\/([\w-]+)\/(check|certify|reject)$/))) {
      const inv = state.innovations.find(function (i) { return i.id === m[1]; });
      if (!inv || inv.submittedToNetwork === false || inv.sharing === 'PRIVATE') throw notFound();
      const KEYS = ['functionalTesting', 'securityReview', 'dataIntegrity', 'compatibility', 'sensitiveScan', 'ipDependencyReview', 'installRollback'];
      if (m[2] === 'check') {
        if (KEYS.indexOf(body.check) === -1) throw new HttpError(400, 'check_invalid');
        const evidence = cleanMulti(body.evidence, 1000);
        if (body.value === true && evidence.length < 10) throw new HttpError(400, 'evidence_required', 'Record the evidence for this check (test run, reviewer, result) before marking it passed.');
        inv.certification.checks[body.check] = body.value === true;
        inv.certification.evidence = inv.certification.evidence || {};
        if (body.value === true) inv.certification.evidence[body.check] = { text: evidence, at: new Date(now).toISOString(), by: 'Liberty OS HQ' }; else delete inv.certification.evidence[body.check];
        if (inv.certification.status === 'submitted') inv.certification.status = 'in_review';
        if (inv.certification.status === 'certified' && body.value !== true) inv.certification.status = 'in_review';
      } else if (m[2] === 'certify') {
        const missing = KEYS.filter(function (k) { return inv.certification.checks[k] !== true; });
        if (missing.length) throw new HttpError(409, 'checks_incomplete', 'Cannot certify: ' + missing.length + ' required check(s) have not passed.');
        inv.certification.status = 'certified'; inv.certification.certifiedAt = new Date(now).toISOString();
        inv.history.push({ at: inv.certification.certifiedAt, by: 'Liberty OS HQ', note: 'Certified' });
        log(state, { kind: 'certification', text: 'Certified "' + inv.name + '"' });
      } else {
        inv.certification.status = 'changes_requested'; inv.history.push({ at: new Date(now).toISOString(), by: 'Liberty OS HQ', note: 'Changes requested: ' + clean(body.reason, 200) });
      }
      store.save(); return { innovation: Object.assign(innovationView(state, actor, inv, true), { certificationStatus: inv.certification.status }) };
    }
    if (method === 'POST' && path === '/api/hq/credits') {
      const d = access.retailerById(state, body.retailerId); if (!d) throw notFound();
      const inv = state.innovations.find(function (i) { return i.id === body.innovationId && i.ownerId === d.id; });
      if (!inv) throw new HttpError(400, 'innovation_invalid', 'Credits are tied to one of this retailer\'s submitted innovations.');
      if (inv.certification.status !== 'certified') throw new HttpError(409, 'not_certified', 'Credits require a certified, approved contribution.');
      const tier = CREDIT_TIERS[body.tier]; if (!tier) throw new HttpError(400, 'tier_invalid');
      if (d.credits.some(function (c) { return c.innovationId === inv.id && c.status !== 'rejected'; })) throw new HttpError(409, 'duplicate_credit', 'This contribution already has a credit.');
      const cents = body.tier === 'exceptional' ? Math.min(Number(body.cents) || 0, 49900) : tier.cents;
      const c = { id: id('cr'), innovationId: inv.id, innovationName: inv.name, tier: body.tier, label: tier.label, cents: cents, status: 'pending approval', at: new Date(now).toISOString(), note: 'Membership credit only — never cash. Applied to future membership fees.' };
      d.credits.push(c); store.save(); return { credit: c };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/hq\/credits\/([\w-]+)\/(approve|reject)$/))) {
      let found = null; state.retailers.forEach(function (d) { d.credits.forEach(function (c) { if (c.id === m[1]) found = { d: d, c: c }; }); });
      if (!found) throw notFound();
      found.c.status = m[2] === 'approve' ? 'approved' : 'rejected'; found.c.decidedAt = new Date(now).toISOString();
      log(state, { kind: 'credit', text: found.c.label + ' for ' + found.d.short + ' ' + found.c.status });
      store.save(); return { credit: found.c };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/hq\/moderation\/([\w-]+)$/))) {
      const item = state.moderation.find(function (x) { return x.id === m[1]; }); if (!item) throw notFound();
      const p = state.posts.find(function (x) { return x.id === item.postId; });
      const action = clean(body.action, 20);
      if (action === 'approve') { if (p) p.status = 'published'; item.status = 'approved'; }
      else if (action === 'remove') { if (p) p.status = 'removed'; item.status = 'removed'; }
      else if (action === 'dismiss') { item.status = 'dismissed'; }
      else throw new HttpError(400, 'action_invalid');
      item.decidedAt = new Date(now).toISOString(); store.save(); return { item: item };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/hq\/bugs\/([\w-]+)$/))) {
      const b = state.bugs.find(function (x) { return x.id === m[1]; }); if (!b) throw notFound();
      const att = clean(body.attribution, 40), ev = cleanMulti(body.evidence, 1500);
      if (ATTRIBUTIONS.indexOf(att) === -1) throw new HttpError(400, 'attribution_invalid');
      if (att !== 'undetermined' && ev.length < 20) throw new HttpError(400, 'evidence_required', 'A cause other than Undetermined needs reproducible evidence (what was reproduced, on which clean release).');
      b.attribution = att; b.evidence = ev; b.status = clean(body.status, 40) || b.status; store.save(); return { bug: b };
    }
    if (method === 'POST' && (m = path.match(/^\/api\/hq\/applications\/([\w-]+)$/))) {
      const a = state.applications.find(function (x) { return x.id === m[1]; }); if (!a) throw notFound();
      const s = clean(body.status, 20); if (['New', 'Reviewing', 'Approved', 'Declined'].indexOf(s) === -1) throw new HttpError(400, 'status_invalid');
      a.status = s; store.save(); return { application: a };
    }
    throw notFound();
  }

  throw notFound();
}

function convertToPerpetual(state, d, now, by) {
  const cur = lic.verify(licenseFor(state, d.id).token, state.keys.publicKeyPem);
  if (cur && cur.type === 'perpetual') throw new HttpError(409, 'already_perpetual', 'This install already has a perpetual license.');
  const payload = lic.perpetualPayload({ licenseId: id('lic'), retailerId: d.id, instanceId: d.instanceId, issuedAt: now, convertedFrom: cur ? cur.licenseId : null });
  state.licenses.push({ id: payload.licenseId, retailerId: d.id, token: lic.sign(payload, store.hqPrivateKey()), issuedAt: payload.issuedAt });
  state.transactions.push({ id: id('txn'), retailerId: d.id, kind: 'perpetual_purchase', amountCents: 1499500, simulated: true, at: new Date(now).toISOString(), note: 'SIMULATED — no payment collected (' + by + ')' });
  d.membership = { plan: 'network-50', status: 'complimentary', basis: '90 days included with perpetual purchase', startedAt: new Date(now).toISOString(), endsAt: new Date(now + 90 * DAY).toISOString(), autoBill: false };
  log(state, { kind: 'license', text: d.short + ' converted to a perpetual license (simulated $14,995)' });
  store.save();
  return { ok: true, licenseId: payload.licenseId, membership: d.membership };
}

function screenshotSvg(inv, n) {
  const esc = function (s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
  const rows = (inv.benefits || []).slice(0, 3);
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" font-family="Inter,Segoe UI,Arial,sans-serif">' +
    '<rect width="640" height="360" rx="14" fill="#f4f6fa"/><rect x="0" y="0" width="640" height="48" rx="14" fill="#1b3461"/><rect x="0" y="34" width="640" height="14" fill="#1b3461"/>' +
    '<text x="22" y="31" fill="#fff" font-size="16" font-weight="700">' + esc(inv.name) + '</text><text x="618" y="31" fill="#c9d4ea" font-size="12" text-anchor="end">Preview ' + n + ' · demo</text>' +
    rows.map(function (r, i) { return '<rect x="24" y="' + (72 + i * 84) + '" width="592" height="68" rx="10" fill="#fff" stroke="#dde3ee"/><circle cx="56" cy="' + (106 + i * 84) + '" r="14" fill="' + (i === 0 ? '#b22234' : '#1b3461') + '" opacity=".9"/><text x="82" y="' + (111 + i * 84) + '" fill="#1d2433" font-size="15">' + esc(r) + '</text>'; }).join('') +
    '</svg>';
}

module.exports = { route, HttpError, ANTITRUST, sanitize, quoteMath, TOPICS };
