'use strict';
/**
 * Centralized Imported GraphQL client. All Imported API calls go through here so
 * auth, the version header, cost-based throttling and error logging live in one
 * place. READ-ONLY in Step 1 — this module only issues queries, never mutations.
 */
const config = require('../config');
const auth = require('./jobberAuth');
const store = require('./jobberStore');
const logger = require('../logger');

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/**
 * Run a GraphQL query. Handles THROTTLED / 429 by waiting for the cost bucket
 * to refill, up to a few retries. Returns the `data` object.
 * `ctx` (optional) tags any logged error (e.g. { stage:'clients', afterCursor }).
 */
async function graphql(query, variables, ctx) {
  ctx = ctx || {};
  var attempts = 0;
  while (true) {
    attempts++;
    var token = await auth.getAccessToken();
    var ctrl = new AbortController();
    var to = setTimeout(function () { ctrl.abort(); }, config.jobber.timeoutMs);
    var res, body;
    try {
      res = await fetch(config.jobber.graphqlUrl, {
        method: 'POST', signal: ctrl.signal,
        headers: {
          'content-type': 'application/json',
          'accept': 'application/json',
          'authorization': 'Bearer ' + token,
          'X-JOBBER-GRAPHQL-VERSION': config.jobber.apiVersion,
        },
        body: JSON.stringify({ query: query, variables: variables || {} }),
      });
      body = await res.json().catch(function () { return {}; });
    } finally { clearTimeout(to); }

    // DDoS limiter: 429 → wait and retry
    if (res.status === 429) {
      if (attempts <= 5) { await sleep(2000 * attempts); continue; }
      var e429 = new Error('jobber_rate_limited'); e429.status = 429; e429.friendly = 'Imported rate limit (429).';
      store.addError(Object.assign({ type: 'rate_limit', message: e429.friendly }, ctx)); throw e429;
    }

    var errors = body && body.errors;
    var throttled = errors && errors.some(function (er) { return (er.extensions && er.extensions.code) === 'THROTTLED'; });
    if (throttled && attempts <= 6) {
      var cost = body.extensions && body.extensions.cost;
      var ts = cost && cost.throttleStatus;
      var waitMs = 1500;
      if (ts && cost.requestedQueryCost) {
        var need = cost.requestedQueryCost - (ts.currentlyAvailable || 0);
        var rate = ts.restoreRate || 500;
        waitMs = Math.min(15000, Math.max(1000, Math.ceil((need / rate) * 1000) + 250));
      }
      logger.warn('jobber throttled — waiting', { waitMs: waitMs, attempt: attempts });
      await sleep(waitMs); continue;
    }

    if (!res.ok || (errors && errors.length)) {
      var msg = (errors && errors[0] && errors[0].message) || ('HTTP ' + res.status);
      store.addError(Object.assign({ type: 'graphql', status: res.status, message: msg }, ctx));
      var e = new Error('jobber_graphql_error'); e.status = res.status; e.friendly = msg; e.errors = errors; throw e;
    }
    return body.data || {};
  }
}

// Minimal query to confirm the connection and capture the account identity.
async function fetchAccount() {
  var data = await graphql('query { account { id name } }', {}, { stage: 'account' });
  return (data && data.account) || null;
}

// Ask Imported for the real field names on a type (GraphQL introspection). Used to
// self-correct when a guessed field is wrong, so we never have to guess twice.
async function introspectFields(typeName) {
  try {
    var data = await graphql('query($n:String!){ __type(name:$n){ fields { name } } }', { n: typeName }, { stage: 'introspect' });
    var t = data && data.__type;
    return (t && Array.isArray(t.fields)) ? t.fields.map(function (f) { return f.name; }) : null;
  } catch (e) { return null; }
}

// Read-only SAMPLE fetch: pull a few records from each core collection so we can
// inspect the real Imported data shape — now including the financial + relationship
// fields (amounts, dates, client links). Each collection is fetched independently;
// on an error we also introspect that type's real field names so the exact field
// is revealed immediately.
async function fetchSample(limit) {
  limit = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 50);
  var out = { account: null, collections: {} };
  try { out.account = await fetchAccount(); }
  catch (e) { out.accountError = (e && e.friendly) || 'Account query failed.'; }

  var specs = [
    ['clients', 'Client', 'id firstName lastName companyName emails { address } phones { number }'],
    ['jobs', 'Job', 'id jobNumber title jobStatus startAt endAt total client { id name }'],
    ['quotes', 'Quote', 'id quoteNumber quoteStatus amounts { total } client { id name } createdAt'],
    ['invoices', 'Invoice', 'id invoiceNumber invoiceStatus amounts { total } client { id name } issuedDate'],
    ['properties', 'Property', 'id address { city province } client { id }'],
  ];
  // Run all collections in PARALLEL (the token was just warmed by fetchAccount),
  // so the whole sample returns in a couple of round-trips instead of a dozen
  // sequential calls that time out. On a field error, introspect the real names.
  var tasks = specs.map(function (spec) {
    var name = spec[0], typeName = spec[1], fields = spec[2];
    var query = 'query($n:Int!){ ' + name + '(first:$n){ totalCount nodes { ' + fields + ' } } }';
    return graphql(query, { n: limit }, { stage: name }).then(function (data) {
      var conn = (data && data[name]) || {};
      return [name, { ok: true, totalCount: (conn.totalCount == null ? null : conn.totalCount), sample: conn.nodes || [] }];
    }).catch(function (e) {
      return introspectFields(typeName).then(function (avail) {
        return [name, { ok: false, error: (e && e.friendly) || 'Query failed.', availableFields: avail }];
      });
    });
  });
  var results = await Promise.all(tasks);
  results.forEach(function (pair) { out.collections[pair[0]] = pair[1]; });
  return out;
}

// Walk ALL pages of a connection (cursor pagination) and return every node.
// collectionKey e.g. 'clients'; nodeFields is the GraphQL selection inside nodes.
// Throttling/429 are handled inside graphql(). A page cap guards against runaway.
async function fetchAll(collectionKey, nodeFields, opts) {
  opts = opts || {};
  var pageSize = Math.min(Math.max(parseInt(opts.pageSize, 10) || 100, 1), 100);
  var maxPages = Math.min(parseInt(opts.maxPages, 10) || 200, 1000);
  var cursor = null, page = 0, all = [], totalCount = null;
  while (page < maxPages) {
    page++;
    var query = 'query($n:Int!,$after:String){ ' + collectionKey +
      '(first:$n, after:$after){ totalCount pageInfo { hasNextPage endCursor } nodes { ' + nodeFields + ' } } }';
    var data = await graphql(query, { n: pageSize, after: cursor }, { stage: collectionKey, page: page });
    var conn = (data && data[collectionKey]) || {};
    if (totalCount == null) totalCount = (conn.totalCount == null ? null : conn.totalCount);
    var nodes = conn.nodes || [];
    for (var i = 0; i < nodes.length; i++) all.push(nodes[i]);
    var pi = conn.pageInfo || {};
    if (!pi.hasNextPage || !pi.endCursor) break;
    cursor = pi.endCursor;
  }
  return { nodes: all, totalCount: totalCount, pages: page };
}

// Inspect several Imported types at once → { TypeName: [fieldNames] }. Read-only.
async function inspectTypes(names) {
  var pairs = await Promise.all((names || []).map(function (t) {
    return introspectFields(t).then(function (fields) { return [t, fields]; });
  }));
  var out = {};
  pairs.forEach(function (p) { out[p[0]] = p[1]; });
  return out;
}

// ---------------------------------------------------------------------------
// Lead source / referral discovery. Imported exposes "Lead source" and custom
// fields (like "Referral Source") under names we can't know in advance, so we ask
// the schema which Client fields look relevant, build a safe selection for each
// (scalars, one level of objects, union fragments for custom fields), and fetch
// them in a SEPARATE pass — so a wrong guess can never break the main import.
// ---------------------------------------------------------------------------
const TYPE_DETAIL_Q = 'query($n:String!){ __type(name:$n){ kind name ' +
  'fields { name args { name type { kind } } type { kind name ofType { kind name ofType { kind name ofType { kind name } } } } } ' +
  'possibleTypes { name } } }';

function unwrapType(t) {
  var list = false;
  while (t && (t.kind === 'NON_NULL' || t.kind === 'LIST')) { if (t.kind === 'LIST') list = true; t = t.ofType; }
  return t ? { kind: t.kind, name: t.name, list: list } : null;
}

async function typeDetail(name, cache) {
  if (cache[name] !== undefined) return cache[name];
  var info = null;
  try {
    var data = await graphql(TYPE_DETAIL_Q, { n: name }, { stage: 'introspect_detail' });
    info = (data && data.__type) || null;
  } catch (e) { info = null; }
  cache[name] = info;
  return info;
}

// Build a GraphQL selection for a type. Scalars/enums always; nested objects only
// while depth > 0; unions/interfaces get __typename + one inline fragment each.
async function buildSelection(typeName, depth, cache) {
  var info = await typeDetail(typeName, cache);
  if (!info) return '';
  var parts = [];
  if (info.kind === 'UNION' || info.kind === 'INTERFACE') parts.push('__typename');
  if (info.kind === 'UNION' || info.kind === 'INTERFACE') {
    var pts = info.possibleTypes || [];
    for (var i = 0; i < pts.length; i++) {
      var sub = await buildSelection(pts[i].name, depth, cache);
      if (sub) parts.push('... on ' + pts[i].name + ' { ' + sub + ' }');
    }
  }
  var fields = info.fields || [];
  for (var j = 0; j < fields.length; j++) {
    var f = fields[j];
    if ((f.args || []).some(function (a) { return a.type && a.type.kind === 'NON_NULL'; })) continue; // needs args we can't supply
    var u = unwrapType(f.type);
    if (!u) continue;
    if (u.kind === 'SCALAR' || u.kind === 'ENUM') parts.push(f.name);
    else if (depth > 0 && (u.kind === 'OBJECT' || u.kind === 'INTERFACE' || u.kind === 'UNION')) {
      var s2 = await buildSelection(u.name, depth - 1, cache);
      if (s2 && !/^(__typename\s*)?$/.test(s2)) parts.push(f.name + ' { ' + s2 + ' }');
    }
  }
  return parts.join(' ');
}

const REFERRAL_FIELD_RE = /lead|referr|source|attribut|custom/i;

// Returns { byClient: { jobberClientId: { fieldName: value } }, candidates:[...], used:[...], errors:[...] }.
async function fetchClientReferralData() {
  var cache = {};
  var info = await typeDetail('Client', cache);
  var out = { byClient: {}, candidates: [], used: [], errors: [] };
  if (!info || !info.fields) { out.errors.push('Could not read the Client type from the old system.'); return out; }
  var cands = [];
  for (var i = 0; i < info.fields.length; i++) {
    var f = info.fields[i];
    if (!REFERRAL_FIELD_RE.test(f.name)) continue;
    if ((f.args || []).some(function (a) { return a.type && a.type.kind === 'NON_NULL'; })) continue;
    var u = unwrapType(f.type);
    if (!u) continue;
    var sel = (u.kind === 'SCALAR' || u.kind === 'ENUM') ? f.name : await buildSelection(u.name, 1, cache);
    if (!sel) continue;
    cands.push({ name: f.name, selection: (u.kind === 'SCALAR' || u.kind === 'ENUM') ? f.name : f.name + ' { ' + sel + ' }' });
  }
  // When the client was created in the old system dates each referral.
  if (info.fields.some(function (f) { return f.name === 'createdAt'; })) cands.push({ name: 'createdAt', selection: 'createdAt' });
  out.candidates = cands.map(function (c) { return c.name; });
  if (!cands.length) { out.errors.push('Imported shows no lead-source / referral / custom fields on Client.'); return out; }

  async function pass(list) {
    var r = await fetchAll('clients', 'id ' + list.map(function (c) { return c.selection; }).join(' '), { pageSize: 40, maxPages: 400 });
    r.nodes.forEach(function (n) {
      if (!n || !n.id) return;
      var row = out.byClient[n.id] || (out.byClient[n.id] = {});
      list.forEach(function (c) { if (n[c.name] !== undefined) row[c.name] = n[c.name]; });
    });
  }
  try { await pass(cands); out.used = out.candidates.slice(); return out; }
  catch (e) {
    out.errors.push('Combined query failed (' + ((e && e.friendly) || 'error') + '); trying each field on its own.');
    out.byClient = {};
  }
  for (var k = 0; k < cands.length; k++) {
    try { await pass([cands[k]]); out.used.push(cands[k].name); }
    catch (e2) { out.errors.push(cands[k].name + ': ' + ((e2 && e2.friendly) || 'failed')); }
  }
  return out;
}

module.exports = { fetchClientReferralData: fetchClientReferralData, graphql: graphql, fetchAccount: fetchAccount, fetchSample: fetchSample, fetchAll: fetchAll, introspectFields: introspectFields, inspectTypes: inspectTypes };
