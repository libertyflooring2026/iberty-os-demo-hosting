'use strict';
/**
 * Catalog API client — the ONLY place that talks HTTP to the catalog.
 * Responsibilities: auth, headers, request handling, pagination, retries,
 * error handling, normalization (via mapping.js), and safe logging.
 *
 * NOTE: Catalog's exact endpoints/auth/schema are not yet confirmed, so the
 * live request paths are configurable and marked with TODO. In mock mode the
 * client serves sample data so the whole stack runs today.
 */
const https = require('https');
const http = require('http');
const { URL } = require('url');
const config = require('./config');
const logger = require('./logger');
const mapping = require('./mapping');
const mock = require('./mock');

// --- diagnostics state (safe to expose; contains no secrets) ---
const diag = {
  mock: config.mock,
  live: config.isLive,
  baseUrlConfigured: !!config.rollmaster.baseUrl,
  apiKeyConfigured: !!config.rollmaster.apiKey,
  authScheme: config.rollmaster.authScheme,
  lastSuccessAt: null,
  lastRequestPath: null,
  lastError: null,
  lastLatencyMs: null,
  apiVersion: null,
  requestCount: 0,
  errorCount: 0,
};

function buildAuth(urlObj, headers) {
  const rm = config.rollmaster;
  if (config.mock) return;
  switch (rm.authScheme) {
    case 'bearer':
      headers[rm.authHeader || 'Authorization'] = 'Bearer ' + rm.apiKey;
      break;
    case 'header':
      headers[rm.authHeader || 'X-API-Key'] = rm.apiKey;
      break;
    case 'query':
      urlObj.searchParams.set(rm.authQueryParam || 'api_key', rm.apiKey);
      break;
    case 'basic':
      headers['Authorization'] = 'Basic ' + Buffer.from(rm.basicUser + ':' + rm.basicPass).toString('base64');
      break;
    default:
      headers['Authorization'] = 'Bearer ' + rm.apiKey;
  }
}

function rawRequest(pathAndQuery, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    let urlObj;
    try {
      urlObj = new URL(pathAndQuery, config.rollmaster.baseUrl);
    } catch (e) {
      return reject(Object.assign(new Error('bad_url'), { code: 'bad_url' }));
    }
    const headers = { 'Accept': 'application/json', 'User-Agent': 'OakStoneDemo-Backend/1.0' };
    buildAuth(urlObj, headers);
    if (opts.headers) Object.keys(opts.headers).forEach(function (k) { headers[k] = opts.headers[k]; });
    const method = opts.method || 'GET';
    const payload = opts.body != null ? String(opts.body) : null;
    if (payload != null) {
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const lib = urlObj.protocol === 'http:' ? http : https;
    const req = lib.request(urlObj, { method: method, headers, timeout: opts.timeoutMs || config.rollmaster.timeoutMs }, function (res) {
      let body = '';
      res.on('data', function (c) { body += c; });
      res.on('end', function () {
        // capture API version header if Catalog provides one
        const ver = res.headers['x-api-version'] || res.headers['api-version'];
        if (ver) diag.apiVersion = ver;
        // Short, non-secret snippet of the upstream response so real errors are visible.
        const detail = (body || '').replace(/\s+/g, ' ').trim().slice(0, 400) || null;
        function er(code) { return Object.assign(new Error(code), { code: code, status: res.statusCode, detail: detail }); }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve({ status: res.statusCode, json: body ? JSON.parse(body) : null, headers: res.headers }); }
          catch (e) { reject(er('bad_json')); }
        } else if (res.statusCode === 401) {
          reject(er('auth'));
        } else if (res.statusCode === 403) {
          reject(er('forbidden'));
        } else if (res.statusCode === 404) {
          reject(er('not_found'));
        } else if (res.statusCode === 429) {
          reject(er('rate_limited'));
        } else {
          reject(er('upstream'));
        }
      });
    });
    req.on('timeout', function () { req.destroy(Object.assign(new Error('timeout'), { code: 'timeout' })); });
    req.on('error', function (e) { reject(Object.assign(e, { code: e.code || 'network' })); });
    if (payload != null) req.write(payload);
    req.end();
  });
}

// ---- session token (Catalog data endpoints require a token, not just the key) ----
// IMPORTANT: Catalog caps concurrent sessions (seen: "LIMIT OF 004 SESSIONS").
// So we mint ONE token and reuse it everywhere, and acquisition is single-flight
// (concurrent callers share the same in-progress request instead of each opening
// a session). Data requests must also be serialized — see rmQueue below.
const session = { token: null, acquiredAt: 0, companies: null, alias: null };
let tokenInFlight = null;
function getToken(force) {
  if (config.mock) return Promise.resolve(null);
  if (!force && session.token && (Date.now() - session.acquiredAt) < config.rollmaster.tokenTtlMs) return Promise.resolve(session.token);
  if (tokenInFlight) return tokenInFlight; // single-flight: don't open multiple sessions at once
  const form = new URLSearchParams();
  form.set('granttype', config.rollmaster.grantType || 'client');
  if (config.rollmaster.username) form.set('username', config.rollmaster.username);
  if (config.rollmaster.password) form.set('password', config.rollmaster.password);
  tokenInFlight = rawRequest(config.rollmaster.tokenPath, { method: 'POST', body: form.toString() }).then(function (r) {
    const t = r.json && (r.json.TOKEN || r.json.token || r.json.Token);
    if (!t) { const e = new Error('no_token'); e.code = 'no_token'; e.friendly = 'The token endpoint responded but returned no token (check username/password or grant type).'; throw e; }
    session.token = t; session.acquiredAt = Date.now();
    session.companies = r.json.COMPANIES || null; session.alias = r.json.ALIAS || null;
    diag.tokenAcquiredAt = new Date().toISOString();
    tokenInFlight = null;
    return t;
  }, function (err) { tokenInFlight = null; throw err; });
  return tokenInFlight;
}

// Serialize all token-authenticated requests so we never exceed the session cap.
let rmChain = Promise.resolve();
function rmSerial(fn) {
  const run = rmChain.then(fn, fn);
  rmChain = run.then(function () {}, function () {});
  return run;
}

// GET with retries (exponential backoff) for transient failures.
function rmGet(pathAndQuery, extraHeaders, ropts) {
  ropts = ropts || {};
  const maxRetries = ropts.retries != null ? ropts.retries : config.rollmaster.maxRetries;
  diag.requestCount++;
  diag.lastRequestPath = String(pathAndQuery).split('?')[0]; // path only, never query (could carry api_key)
  let attempt = 0;
  const started = Date.now();
  function tryOnce() {
    return rawRequest(pathAndQuery, { headers: extraHeaders || undefined, timeoutMs: ropts.timeoutMs }).then(function (r) {
      diag.lastSuccessAt = new Date().toISOString();
      diag.lastLatencyMs = Date.now() - started;
      return r;
    }).catch(function (err) {
      const transient = ['timeout', 'rate_limited', 'network', 'upstream'].indexOf(err.code) >= 0;
      if (transient && attempt < maxRetries) {
        attempt++;
        const wait = Math.min(2000, 200 * Math.pow(2, attempt));
        logger.warn('Catalog transient error, retrying', { code: err.code, attempt, wait });
        return new Promise(function (res) { setTimeout(res, wait); }).then(tryOnce);
      }
      diag.errorCount++;
      diag.lastError = { code: err.code || 'error', status: err.status || null, at: new Date().toISOString() };
      throw err;
    });
  }
  return tryOnce();
}

/**
 * Fetch ALL products with pagination.
 * TODO(real): confirm Catalog's product endpoint + pagination params.
 * Defaults assume `/products?page=N&pageSize=M` with a JSON array or {data:[...]}.
 */
function fetchAllRawProducts(opts) {
  opts = opts || {};
  if (config.mock) return Promise.resolve(mock.listRaw(opts));

  const rm = config.rollmaster;
  const all = [];
  let page = 1;
  function nextPage() {
    const params = new URLSearchParams();
    params.set('page', String(page));
    params.set('pageSize', String(rm.pageSize));
    if (opts.manufacturerId) params.set('manufacturerId', opts.manufacturerId);
    if (opts.styleId) params.set('styleId', opts.styleId);
    if (opts.search) params.set('search', opts.search);
    // TODO(real): set the correct product endpoint path here.
    const path = (process.env.ROLLMASTER_PRODUCTS_PATH || '/products') + '?' + params.toString();
    return rmGet(path).then(function (r) {
      const items = Array.isArray(r.json) ? r.json
        : (r.json && Array.isArray(r.json.data) ? r.json.data
          : (r.json && Array.isArray(r.json.products) ? r.json.products : []));
      items.forEach(function (it) { all.push(it); });
      const more = items.length >= rm.pageSize && page < rm.maxPages;
      if (more) { page++; return nextPage(); }
      return all;
    });
  }
  return nextPage();
}

function isActive(raw) {
  const st = String(mapping.pick(raw, 'status') || '').toLowerCase();
  if (!st) return true; // unknown status -> keep
  return !/(discontinued|inactive|false|0|no)/.test(st);
}

// ---- high-level API consumed by routes ----

function listManufacturers() {
  return fetchAllRawProducts({}).then(function (raws) {
    const map = new Map();
    raws.filter(isActive).forEach(function (raw) {
      const id = mapping.pick(raw, 'manufacturerId') || mapping.pick(raw, 'manufacturer');
      const name = mapping.pick(raw, 'manufacturer');
      if (name && !map.has(id)) map.set(id, { id: id, name: name });
    });
    return Array.from(map.values()).sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); });
  });
}

function listStyles(manufacturerId) {
  return fetchAllRawProducts({ manufacturerId: manufacturerId }).then(function (raws) {
    const map = new Map();
    raws.filter(isActive).forEach(function (raw) {
      const id = mapping.pick(raw, 'styleId') || mapping.pick(raw, 'style');
      const name = mapping.pick(raw, 'style');
      if (name && !map.has(id)) {
        const n = mapping.normalizeProduct(raw);
        map.set(id, { styleId: id, styleName: name, flooringType: n.flooringType });
      }
    });
    return Array.from(map.values()).sort(function (a, b) { return String(a.styleName).localeCompare(String(b.styleName)); });
  });
}

function listColors(styleId) {
  return fetchAllRawProducts({ styleId: styleId }).then(function (raws) {
    return raws.filter(isActive).map(mapping.normalizeProduct).map(function (n) {
      return {
        productId: n.rollmasterProductId, colorName: n.color, sku: n.sku,
        cost: n.cost, retailPrice: n.retailPrice, unit: n.unit,
        rollWidth: n.rollWidth, patternRepeat: n.patternRepeat, horizontalRepeat: n.horizontalRepeat,
        flooringType: n.flooringType, status: n.status,
      };
    }).sort(function (a, b) { return String(a.colorName).localeCompare(String(b.colorName)); });
  });
}

function searchProducts(opts) {
  return fetchAllRawProducts(opts).then(function (raws) {
    const normalized = raws.map(mapping.normalizeProduct);
    return normalized;
  });
}

function getProduct(productId) {
  if (config.mock) {
    const raw = mock.RAW_PRODUCTS.find(function (p) { return p.ProductID === productId; });
    return Promise.resolve(raw ? mapping.normalizeProduct(raw) : null);
  }
  // TODO(real): confirm single-product endpoint, e.g. `/products/{id}`.
  const path = (process.env.ROLLMASTER_PRODUCT_PATH || '/products/') + encodeURIComponent(productId);
  return rmGet(path).then(function (r) {
    const raw = r.json && (r.json.data || r.json.product || r.json);
    return raw ? mapping.normalizeProduct(raw) : null;
  });
}

// READ-ONLY connectivity + auth test using Catalog's documented demo endpoint
// (/api/demo/version). Proves the key is accepted and the response is live — it
// never reads or writes business data.
function ping() {
  if (config.mock) {
    return Promise.resolve({ ok: true, mode: 'mock', message: 'Mock mode — not calling the real Catalog API.' });
  }
  if (!config.rollmaster.baseUrl) {
    return Promise.resolve({ ok: false, mode: 'live', reason: 'not_configured', message: 'ROLLMASTER_BASE_URL is not set.' });
  }
  if (!config.rollmaster.apiKey && config.rollmaster.authScheme !== 'basic') {
    return Promise.resolve({ ok: false, mode: 'live', reason: 'not_configured', message: 'ROLLMASTER_API_KEY is not set.' });
  }
  const started = Date.now();
  return rmGet(config.rollmaster.healthPath).then(function (r) {
    const v = r.json && (r.json.version || r.json.Version || r.json.VERSION || r.json.apiVersion || null);
    if (v) diag.apiVersion = String(v);
    return { ok: true, mode: 'live', status: r.status, latencyMs: Date.now() - started, version: v || null, sample: r.json || null, message: 'Live Catalog responded.' };
  }).catch(function (err) {
    return { ok: false, mode: 'live', reason: err.code || 'error', status: err.status || null, message: friendlyError(err) };
  });
}

function testConnection() { return ping(); }

// READ-ONLY API inventory: ask Catalog for its own OpenAPI/Swagger definition
// (tries the common spec locations) and return the list of available endpoints +
// methods. Fetches only a machine-readable spec file — no business data.
function fetchCatalog() {
  if (config.mock) return Promise.resolve({ ok: false, mode: 'mock', message: 'Turn off mock mode to inventory the live API.' });
  const acct = config.rollmaster.account;
  const cands = [
    '/api/' + acct + '/swagger.json', '/api/' + acct + '/openapi.json',
    '/api/' + acct + '/swagger', '/api/' + acct + '/openapi',
    '/swagger.json', '/openapi.json', '/api/swagger.json',
    '/api/' + acct,
  ];
  let i = 0;
  function tryNext() {
    if (i >= cands.length) return Promise.resolve({ ok: false, message: 'No machine-readable catalog found at the common paths. We can inventory by reading documented endpoints instead.', tried: cands });
    const p = cands[i++];
    return rmGet(p).then(function (r) {
      const j = r.json;
      if (j && (j.paths || j.swagger || j.openapi)) {
        const paths = {};
        Object.keys(j.paths || {}).forEach(function (pt) {
          paths[pt] = Object.keys(j.paths[pt] || {}).filter(function (m) { return /^(get|post|put|patch|delete)$/i.test(m); }).map(function (m) { return m.toUpperCase(); });
        });
        return { ok: true, source: p, info: (j.info && { title: j.info.title, version: j.info.version }) || null, pathCount: Object.keys(paths).length, paths: paths };
      }
      return tryNext();
    }).catch(function () { return tryNext(); });
  }
  return tryNext();
}

function friendlyError(err) {
  switch (err && err.code) {
    case 'auth': return '401 — the API key was not accepted (missing or incorrect). Re-check the key value.';
    case 'forbidden': return '403 — the key is recognized but not authorized for this address. This almost always means the base URL or account path is still the demo one (api.rmaster.com/api/demo/…) rather than your production Catalog address. Set ROLLMASTER_BASE_URL and ROLLMASTER_HEALTH_PATH to your production values.';
    case 'not_found': return '404 — endpoint path not found. Check the account/application segment in the path (it replaces "demo").';
    case 'no_token': return 'Token endpoint reached but returned no token — check the Catalog username/password or grant type.';
    case 'timeout': return 'Catalog didn\u2019t answer in time (it may be hung on this request).';
    case 'rate_limited': return 'Catalog rate limit reached — try again shortly.';
    case 'bad_url': return 'Connection failed: invalid ROLLMASTER_BASE_URL.';
    case 'bad_json': return 'Catalog returned an unexpected (non-JSON) response.';
    case 'network': return 'Connection failed: network/DNS error reaching Catalog.';
    case 'upstream': {   // Catalog's own server answered with an error: say which, with the start of what it said
      if (isGateway(err)) return 'Catalog\u2019s server isn\u2019t answering right now (' + err.status + (err.status === 502 ? ' Bad Gateway' : err.status === 503 ? ' Service Unavailable' : ' Gateway Timeout') + '). That\u2019s on Catalog\u2019s end.';
      const d = String((err && err.detail) || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
      return 'Catalog\u2019s server had an error' + (err && err.status ? ' (' + err.status + ')' : '') + (d ? ': ' + d : '');
    }
    default: return 'Catalog request failed.';
  }
}

// Build the header set for a token-authenticated request. Catalog's documented
// product/pricing endpoints require BOTH the session `token` header AND the
// `x-api-key` header (the key is NOT just a query param). We send both; the api_key
// query param set by buildAuth stays too (harmless, already accepted).
function authedHeaders(tok) {
  const h = {};
  if (tok) h.token = tok;
  if (config.rollmaster.apiKey) h['x-api-key'] = config.rollmaster.apiKey;
  return h;
}

// Token-authenticated GET: ensure a session token, send it as the `token` header
// (plus x-api-key), and on a 401 refresh the token once and retry.
// Serialized through rmSerial so concurrent callers never open parallel sessions
// (Catalog caps concurrent sessions — "LIMIT OF 004 SESSIONS").
// Catalog's front door (nginx) answering 502/503/504, or the connection dropping: their app server
// failed or hung on the request. (rmGet already retries these.)
function isGateway(err) {
  return !!err && ((err.code === 'upstream' && [502, 503, 504].indexOf(Number(err.status)) >= 0) || err.code === 'ECONNRESET' || err.code === 'socket hang up');
}
// ropts: { timeoutMs, retries } for callers that must answer quickly (a person is waiting on the screen).
function rmGetAuthed(pathAndQuery, ropts) {
  return rmSerial(function () {
    function once(fresh) { return getToken(!!fresh).then(function (tok) { return rmGet(pathAndQuery, authedHeaders(tok), ropts); }); }
    return once(false).catch(function (err) {
      const staleSession = err && err.code === 'upstream' && /token|session|expired|log ?in|not authori[sz]ed|invalid key/i.test(String(err.detail || ''));
      if (err && (err.code === 'auth' || staleSession)) return once(true);
      throw err;
    });
  });
}

// Token-authenticated POST (form-urlencoded) for WRITE endpoints. Serialized like
// the GETs; sends token + x-api-key; refreshes the token once on a 401.
function toForm(obj) {
  const u = new URLSearchParams();
  Object.keys(obj || {}).forEach(function (k) { if (obj[k] != null) u.set(k, String(obj[k])); });
  return u.toString();
}
function rmPostAuthed(pathAndQuery, form) {
  const body = toForm(form);
  function once(tok) {
    const headers = Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, authedHeaders(tok));
    return rawRequest(pathAndQuery, { method: 'POST', body: body, headers: headers });
  }
  return rmSerial(function () {
    return getToken(false).then(once).catch(function (err) {
      if (err && err.code === 'auth') return getToken(true).then(once);
      throw err;
    });
  });
}
// Token-authenticated PATCH (query-param based). Serialized; refreshes token on 401.
function rmPatchAuthed(pathAndQuery, form) {
  const body = form ? toForm(form) : '';
  function once(tok) {
    const headers = Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, authedHeaders(tok));
    return rawRequest(pathAndQuery, { method: 'PATCH', body: body, headers: headers });
  }
  return rmSerial(function () {
    return getToken(false).then(once).catch(function (err) {
      if (err && err.code === 'auth') return getToken(true).then(once);
      throw err;
    });
  });
}

// ---- LIVE catalog + pricing (Broadlume BMS Product / Retail Pricing sections) ----
// Whitelist of READ-ONLY catalog/pricing endpoints we are allowed to call, each
// mapped to the query params it accepts. Nothing here mutates Catalog.
const CATALOG_ENDPOINTS = {
  producttypes: ['company'],
  productcodes: ['company', 'prodtype'],
  productstyles: ['company', 'prodcode', 'prodtype'],
  productstylessearch: ['company', 'catstatus', 'prodcode', 'prodtype', 'term', 'page', 'pagelimit'],
  productcolors: ['company', 'prodcode', 'prodstyle', 'catseq'],
  productstock: ['company', 'barcode', 'catseq'],
  productprice: ['company', 'branch', 'barcode', 'catseq', 'customer', 'customertype', 'shipto'],
  productpagedetails: ['company', 'branch', 'catseq'],
  catalogdetails: ['company', 'barcode', 'catseq'],
  catalogattributes: ['company', 'catseq'],
  attributelabels: ['company', 'prodtype'],
  catalogitems: ['company', 'page', 'pagelimit', 'startdate', 'enddate', 'lastdays'],
  webproducts: ['company', 'page', 'pagelimit', 'role', 'startdate', 'enddate'],
  getcatatrbrands: ['company', 'prodtype'],
  getcatatrcollection: ['company', 'prodtype'],
  associatedproducts: ['company', 'catseq'],
};

function catalogAlias() { return config.rollmaster.alias || config.rollmaster.account; }

// Call one whitelisted catalog/pricing endpoint. `params` is a plain object; only
// the params allowed for that endpoint are forwarded. Returns the raw JSON.
function catalogGet(endpoint, params, ropts) {
  if (config.mock) return Promise.resolve({ ok: false, mode: 'mock', message: 'Turn off mock mode to read the live catalog.' });
  const allowed = CATALOG_ENDPOINTS[endpoint];
  if (!allowed) return Promise.reject(Object.assign(new Error('not_whitelisted'), { code: 'not_whitelisted', detail: 'Endpoint "' + endpoint + '" is not an approved read-only catalog endpoint.' }));
  params = params || {};
  const qs = new URLSearchParams();
  allowed.forEach(function (k) {
    const v = params[k];
    if (v != null && String(v) !== '') qs.set(k, String(v));
  });
  const path = '/api/' + catalogAlias() + '/' + endpoint + (qs.toString() ? '?' + qs.toString() : '');
  return rmGetAuthed(path, ropts).then(function (r) { return r.json; });
}

function catalogEndpointList() { return Object.keys(CATALOG_ENDPOINTS); }

// READ-ONLY: learn how customer IDs / salesperson IDs / branches / types are
// formatted in this account, so writes can mint correct values. Returns config-level
// aggregates only (no customer names/addresses).
function customerConfigSample() {
  if (config.mock) return Promise.resolve({ ok: false, mode: 'mock' });
  const alias = catalogAlias();
  const company = config.rollmaster.company;
  return rmGetAuthed('/api/' + alias + '/customers?company=' + encodeURIComponent(company)).then(function (r) {
    const j = r.json;
    const arr = Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : []));
    const tally = {};
    function bump(bucket, v) { if (v == null) return; v = String(v).trim(); tally[bucket] = tally[bucket] || {}; tally[bucket][v] = (tally[bucket][v] || 0) + 1; }
    const cids = []; const nums = [];
    arr.forEach(function (c) {
      bump('C_SLSID', c.C_SLSID); bump('C_WHSE', c.C_WHSE); bump('C_CUSTTYPE', c.C_CUSTTYPE);
      bump('C_PRICE_LEVEL_DEFAULT', c.C_PRICE_LEVEL_DEFAULT); bump('C_STAT', c.C_STAT); bump('C_TERR', c.C_TERR);
      if (c.C_CID != null) { const id = String(c.C_CID).trim(); cids.push(id); if (/^\d+$/.test(id)) nums.push(parseInt(id, 10)); }
    });
    function top(bucket, n) { const o = tally[bucket] || {}; return Object.keys(o).sort(function (a, b) { return o[b] - o[a]; }).slice(0, n).map(function (k) { return { value: k, count: o[k] }; }); }
    return {
      ok: true, count: arr.length,
      salespeople: top('C_SLSID', 30), warehouses: top('C_WHSE', 10), custtypes: top('C_CUSTTYPE', 15),
      priceLevels: top('C_PRICE_LEVEL_DEFAULT', 15), status: top('C_STAT', 10), territories: top('C_TERR', 15),
      cidSamples: cids.slice(0, 15), cidNumeric: nums.length, cidMax: nums.length ? Math.max.apply(null, nums) : null,
      cidLens: Array.from(new Set(cids.map(function (x) { return x.length; }))).sort(),
    };
  });
}

// READ-ONLY inventory by probing common resource endpoints with GET. Reports the
// HTTP status for each (200 = readable) and the field NAMES of the first record
// (structure only — never values), so we can build the data matrix safely.
function probeResources(custom, extraQuery) {
  if (config.mock) return Promise.resolve({ ok: false, mode: 'mock', message: 'Turn off mock mode to inventory the live API.' });
  const acct = config.rollmaster.account;
  const qs = extraQuery ? ('?' + extraQuery) : '';
  const resources = (Array.isArray(custom) && custom.length) ? custom.slice(0, 60) : ['customers', 'products', 'inventory', 'vendors', 'orders', 'salesorders', 'jobs',
    'purchaseorders', 'invoices', 'quotes', 'estimates', 'salespeople', 'employees', 'items',
    'materials', 'styles', 'colors', 'manufacturers', 'pricing', 'accountsreceivable', 'notes', 'documents', 'reports'];
  // Probe ONE resource at a time (sequential). Even though rmGetAuthed is serialized,
  // we build the result list in order and never fan out a burst that could race the
  // session cap.
  const rows = [];
  function probeOne(rsc) {
    return rmGetAuthed('/api/' + acct + '/' + rsc + qs).then(function (r) {
      const j = r.json; let shape = null, count = null;
      if (Array.isArray(j)) { count = j.length; shape = j.length ? Object.keys(j[0]) : []; }
      else if (j && Array.isArray(j.data)) { count = j.data.length; shape = j.data.length ? Object.keys(j.data[0]) : []; }
      else if (j && Array.isArray(j.Data)) { count = j.Data.length; shape = j.Data.length ? Object.keys(j.Data[0]) : []; }
      else if (j && typeof j === 'object') { shape = Object.keys(j); }
      rows.push({ resource: rsc, status: r.status, readable: true, count: count, fields: (shape || []).slice(0, 40) });
    }).catch(function (e) {
      rows.push({ resource: rsc, status: e.status || null, readable: false, reason: e.code || 'error', detail: (e && e.detail) || null });
    });
  }
  return resources.reduce(function (p, rsc) {
    return p.then(function () { return probeOne(rsc); });
  }, Promise.resolve()).then(function () { return { ok: true, account: acct, resources: rows }; });
}

// Read-only: attempt to acquire a session token and report success WITHOUT
// exposing the token itself. Shows the companies/alias Catalog returns.
function tokenTest() {
  if (config.mock) return Promise.resolve({ ok: false, mode: 'mock', message: 'Turn off mock mode first.' });
  return getToken(true).then(function (tok) {
    return { ok: true, hasToken: !!tok, usernameConfigured: !!config.rollmaster.username, grantType: config.rollmaster.grantType, companies: session.companies, alias: session.alias };
  }).catch(function (err) {
    return { ok: false, reason: err.code || 'error', status: err.status || null, usernameConfigured: !!config.rollmaster.username, grantType: config.rollmaster.grantType, message: (err && (err.friendly || friendlyError(err))), rollmasterSaid: (err && err.detail) || null };
  });
}

function getDiagnostics() {
  return Object.assign({}, diag, { mock: config.mock, live: config.isLive });
}


// ---- COMMERCIAL DEMO (standalone): catalog answered locally, never over the network ----
if (process.env.COMMERCIAL_DEMO === '1') {
  const __local = require('./demoLocal/catalogBackend');
  rmGetAuthed = function (p) { return __local.get(p); };
  rmPostAuthed = function () { return __local.post(); };
  rmPatchAuthed = function () { return __local.patch(); };
  getToken = function () { return Promise.resolve('local'); };
  ping = function () { return Promise.resolve({ ok: true, local: true, message: 'Local catalog (standalone demo)' }); };
}

module.exports = {
  listManufacturers, listStyles, listColors, searchProducts, getProduct,
  testConnection, ping, fetchCatalog, probeResources, getToken, tokenTest, rmGetAuthed, rmPostAuthed, rmPatchAuthed, getDiagnostics, friendlyError, isGateway, fetchAllRawProducts,
  catalogGet, catalogEndpointList, customerConfigSample, catalogAlias, _diag: diag,
};
