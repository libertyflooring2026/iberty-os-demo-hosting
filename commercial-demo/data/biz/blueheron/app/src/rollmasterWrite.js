'use strict';
/**
 * Blue Heron -> Catalog WRITE layer (Phase 1: client -> Catalog customer).
 *
 *   App client (saved in the app)  ->  buildCustomerPayload  ->  POST /customer
 *
 * Nothing here runs automatically yet. Phase 1 is test-first: we expose a
 * dry-run (returns the exact payload, writes nothing) and a single
 * clearly-labeled test-customer create, so the mapping can be verified inside
 * Catalog BEFORE any auto-wiring on client save.
 *
 * SECRETS: no API key or password is referenced here. All auth is handled by
 * rollmasterClient (token + x-api-key, loaded from server-side env only).
 *
 * Catalog customer fields (from the BMS docs / live config probe):
 *   COMPANY  (<=2, required)   C_CID (<=8, required)   C_WHSE (<=2, required)
 *   C_NAME   (<=30, required)  C_ADDR1  C_ADDR2  C_CITY  C_STATE(2)  C_ZIPCD
 *   C_PHONE  (999-999-9999)    C_EMAIL  C_SLSID  C_CUSTTYPE  C_CONTACT
 *   C_PRICE_LEVEL_DEFAULT
 */
const config = require('./config');
const rm = require('./rollmasterClient');

// --- salesperson initials: Marcus -> JAS, Avery -> JSJ, unassigned -> HA (House Account) ---
const SLS_MAP = [
  { re: /\bjimmy\b|\bjim\b|\bsinopoli\b|\bjas\b/i, id: 'JAS' },
  { re: /\bjosh\b|\bjoshua\b|\bjsj\b/i, id: 'JSJ' },
];
function slsId(appClient) {
  const raw = String((appClient && (appClient.assignedSalesperson || appClient.assignedTo || appClient.salesperson)) || '').trim();
  if (raw) { for (let i = 0; i < SLS_MAP.length; i++) if (SLS_MAP[i].re.test(raw)) return SLS_MAP[i].id; }
  return 'HA'; // House Account — no assigned rep
}

// --- Sales territory (C_TERR) = LEAD SOURCE. Catalog territory codes (from the
// account's Sales Territory list): D1 DRIVE BY, E1 EXISTING CUSTOMER, F1
// FAMILY/FRIENDS, I1 INTERNET, IP INTERNAL PURPOSES, N1 NEWSPAPER, R1 REFERRAL.
// The app's referralType values are mapped to the closest code; unknown -> blank
// (left for the rep to set) rather than guessed.
const LEAD_TO_TERR = {
  'past client': 'E1', 'existing customer': 'E1', 'repeat': 'E1',
  'client referral': 'R1', 'referral': 'R1', 'realtor': 'R1', 'designer': 'R1',
  'contractor': 'R1', 'builder': 'R1', 'vendor': 'R1',
  'google': 'I1', 'website': 'I1', 'facebook': 'I1', 'instagram': 'I1',
  'nextdoor': 'I1', 'homeadvisor / angi': 'I1', 'homeadvisor': 'I1', 'angi': 'I1', 'internet': 'I1',
  'walk-in': 'D1', 'walk in': 'D1', 'drive by': 'D1',
  'family/friends': 'F1', 'family': 'F1', 'friend': 'F1',
  'newspaper': 'N1', 'employee': 'IP', 'internal': 'IP',
};
function leadTerr(appClient, opts) {
  opts = opts || {};
  if (opts.terr) return String(opts.terr).toUpperCase().slice(0, 30);
  const ref = String((appClient && appClient.referralType) || '').trim().toLowerCase();
  return ref ? (LEAD_TO_TERR[ref] || '') : '';
}

// --- Customer Type (C_CUSTTYPE) = Residential / Commercial / Builder. The app
// stores the plain word; Catalog expects the account's Customer Type CODE.
// Fill these with the real codes from the Catalog Customer Type dropdown. Until
// a code is set the field is left blank (not guessed), so no bad value is written.
const CUSTTYPE_MAP = {
  residential: '', // e.g. 'R1'
  commercial: '',  // e.g. 'C1'
  builder: '',     // e.g. 'B1'
};
function custType(appClient, opts) {
  opts = opts || {};
  if (opts.custType) return String(opts.custType).slice(0, 30); // explicit code wins
  const v = String((appClient && appClient.customerType) || '').trim().toLowerCase();
  return v ? (CUSTTYPE_MAP[v] || '') : '';
}

// --- US state name -> 2-letter abbreviation (so C_STATE is always 2 chars) ---
const STATES = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO',
  connecticut: 'CT', delaware: 'DE', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID',
  illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA',
  maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS',
  missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ',
  'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH',
  oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC',
  'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA',
  washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY', 'district of columbia': 'DC',
};
function stateAbbr(s) {
  s = String(s || '').trim();
  if (!s) return '';
  if (/^[A-Za-z]{2}$/.test(s)) return s.toUpperCase();
  const k = s.toLowerCase();
  return STATES[k] || s.slice(0, 2).toUpperCase();
}

// --- phone -> 999-999-9999 (Catalog's expected display format); blank if <10 digits ---
function formatPhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (d.length < 10) return '';
  const t = d.length > 10 && d[0] === '1' ? d.slice(1, 11) : d.slice(0, 10);
  return t.slice(0, 3) + '-' + t.slice(3, 6) + '-' + t.slice(6, 10);
}

// --- C_CID (<=8): first letters of last name + last 4 phone digits, uppercased. ---
// Falls back to company name, then first name, then a short time-based suffix so a
// CID is always produced even with no phone on file.
function genCID(appClient, opts) {
  opts = opts || {};
  if (opts.cid) return String(opts.cid).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  const last = String((appClient && appClient.lastName) || '').replace(/[^A-Za-z]/g, '');
  const company = String((appClient && appClient.companyName) || '').replace(/[^A-Za-z]/g, '');
  const first = String((appClient && appClient.firstName) || '').replace(/[^A-Za-z]/g, '');
  const isCo = company && String((appClient && appClient.customerType) || '') === 'Contractor';
  const base = (isCo ? company : (last || company || first || 'CUST')).toUpperCase();
  const digits = String((appClient && appClient.phone) || '').replace(/\D/g, '');
  const suffix = digits.length >= 4 ? digits.slice(-4) : String(Date.now()).slice(-4);
  // keep total <=8: up to 4 letters + 4-digit suffix
  return (base.slice(0, 4) + suffix).slice(0, 8);
}

// --- C_NAME (<=30): "Last, First", else company, else "First Last". ---
function customerName(appClient) {
  const first = String((appClient && appClient.firstName) || '').trim();
  const last = String((appClient && appClient.lastName) || '').trim();
  const company = String((appClient && appClient.companyName) || '').trim();
  let name;
  if (company && String((appClient && appClient.customerType) || '') === 'Contractor') name = company;   // contractors are billed as the company
  else if (last && first) name = last + ', ' + first;
  else if (company) name = company;
  else name = (first + ' ' + last).trim() || company || 'Customer';
  return name.slice(0, 30);
}

// --- parse a one-line property address into C_ADDR1 / C_CITY / C_STATE / C_ZIPCD ---
// Accepts "123 Main St, Durham, NC 28105" and reasonable variants. Anything it
// can't confidently split stays in C_ADDR1 so nothing is lost.
function parseAddress(appClient) {
  const raw = String((appClient && appClient.propertyAddress) || '').replace(/\s+/g, ' ').trim();
  const out = { C_ADDR1: '', C_ADDR2: '', C_CITY: '', C_STATE: '', C_ZIPCD: '' };
  if (!raw) return out;
  const parts = raw.split(',').map(function (p) { return p.trim(); }).filter(Boolean);
  if (parts.length >= 3) {
    out.C_ADDR1 = parts[0].slice(0, 30);
    // middle part(s) before the state/zip chunk are the city (and any line 2)
    out.C_CITY = parts[parts.length - 2].slice(0, 20);
    const sz = parts[parts.length - 1]; // "NC 28105" or "NC 28105-1234"
    const m = sz.match(/([A-Za-z.]+(?:\s[A-Za-z.]+)?)\s+(\d{5}(?:-\d{4})?)/) || sz.match(/([A-Za-z.]+)\s*(\d{5}(?:-\d{4})?)?/);
    if (m) { out.C_STATE = stateAbbr(m[1]); out.C_ZIPCD = (m[2] || '').slice(0, 10); }
    else { out.C_STATE = stateAbbr(sz); }
    if (parts.length >= 4) out.C_ADDR2 = parts[1].slice(0, 30);
  } else if (parts.length === 2) {
    out.C_ADDR1 = parts[0].slice(0, 30);
    const sz = parts[1];
    const m = sz.match(/(.+?)\s+([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)/);
    if (m) { out.C_CITY = m[1].slice(0, 20); out.C_STATE = stateAbbr(m[2]); out.C_ZIPCD = m[3]; }
    else { out.C_CITY = sz.slice(0, 20); }
  } else {
    out.C_ADDR1 = raw.slice(0, 30);
  }
  return out;
}

// --- Map an app client to the Catalog customer form payload (C_ fields). ---
// Catalog tax codes (from GET /taxcode). Tax Code1 = state, Tax Code2 = county.
const TAX_COUNTY_CODE = {
  NC: { MECKLENBURG: '060', CABARRUS: '013', GASTON: '036', IREDELL: '049', LINCOLN: '055', UNION: '090' },
  SC: { YORK: '46', LANCASTER: '29', CHESTERFIELD: '13' },
};
// Resolve {code1:state, code2:county} from the client's detected state + county.
// The app passes taxState / taxCounty (from its own address → county lookup); fall
// back to the parsed mailing state when only that is known.
function taxCodesFor(appClient, opts) {
  opts = opts || {};
  let st = String((appClient && appClient.taxState) || opts.taxState || '').trim().toUpperCase();
  if (!st) { const a = parseAddress(appClient); st = String((a && a.C_STATE) || '').trim().toUpperCase(); }
  if (st !== 'NC' && st !== 'SC') return null;
  const out = { code1: st };
  const county = String((appClient && appClient.taxCounty) || opts.taxCounty || '').replace(/\s+county$/i, '').trim().toUpperCase();
  if (county) { const code = (TAX_COUNTY_CODE[st] || {})[county]; if (code) out.code2 = code; }
  return out;
}

function buildCustomerPayload(appClient, opts) {
  opts = opts || {};
  const addr = parseAddress(appClient);
  const first = String((appClient && appClient.firstName) || '').trim();
  const last = String((appClient && appClient.lastName) || '').trim();
  const contact = (first || last) ? (first + ' ' + last).trim() : '';
  const payload = {
    COMPANY: opts.company || config.rollmaster.company || '1',
    C_CID: genCID(appClient, opts),
    C_WHSE: opts.whse || config.rollmaster.branch || '1',
    C_NAME: customerName(appClient),
    C_SLSID: opts.slsId || slsId(appClient),
  };
  if (addr.C_ADDR1) payload.C_ADDR1 = addr.C_ADDR1;
  if (addr.C_ADDR2) payload.C_ADDR2 = addr.C_ADDR2;
  if (addr.C_CITY) payload.C_CITY = addr.C_CITY;
  if (addr.C_STATE) payload.C_STATE = addr.C_STATE;
  if (addr.C_ZIPCD) payload.C_ZIPCD = addr.C_ZIPCD;
  const phone = formatPhone(appClient && appClient.phone);
  if (phone) payload.C_PHONE = phone;
  const email = String((appClient && appClient.email) || '').trim();
  if (email) payload.C_EMAIL = email.slice(0, 60);
  if (contact) payload.C_CONTACT = contact.slice(0, 30);
  // Sales tax: set BOTH codes like the manual Catalog workflow — Tax Code1 =
  // state (NC/SC), Tax Code2 = county code — so Catalog applies the full
  // state+county rate (e.g. NC 4.75 + Mecklenburg 3.50 = 8.25), matching the app.
  // Catalog's customer read doesn't expose the tax-code field name, and it
  // ignores unknown fields on write, so set the correct value under every plausible
  // field name — the recognized one takes; the rest are ignored (no bad data).
  const tc = taxCodesFor(appClient, opts);
  if (tc) {
    ['C_TAXCD1', 'C_TAXCODE1', 'C_TAX_CODE1', 'C_SALTAXCD1', 'C_STAXCD1', 'C_SALESTAXCD1', 'C_TAXCODE'].forEach(function (k) { payload[k] = tc.code1; });
    if (tc.code2) ['C_TAXCD2', 'C_TAXCODE2', 'C_TAX_CODE2', 'C_SALTAXCD2', 'C_STAXCD2', 'C_SALESTAXCD2'].forEach(function (k) { payload[k] = tc.code2; });
  }
  // Default Job Type (R1 Residential / C1 Commercial / B1 Builder). Catalog
  // flags this field "(Sales Tax)" — it governs taxability — and it is blank on
  // API-created customers, so set it (field name not exposed by read; spray).
  const jt = jobType(appClient, opts); // R1/C1/B1, default R1
  if (jt) ['C_JOBTYPE', 'C_DEFJOBTYPE', 'C_JOBTYP', 'C_DEF_JOBTYPE', 'C_DJOBTYPE', 'C_DEFAULT_JOBTYPE'].forEach(function (k) { payload[k] = jt; });
  const terr = leadTerr(appClient, opts); // sales territory = lead source
  if (terr) payload.C_TERR = terr;
  const ct = custType(appClient, opts); // residential/commercial/builder (Customer Type)
  if (ct) payload.C_CUSTTYPE = ct;
  if (opts.priceLevel) payload.C_PRICE_LEVEL_DEFAULT = opts.priceLevel;
  if (opts.taxId) payload.C_TAXID = String(opts.taxId).slice(0, 30); // sales-tax-exempt ID, when provided
  return payload;
}

// --- Create a Catalog customer from an app client. ---
// dryRun:true returns the payload WITHOUT calling Catalog (verify the mapping).
function createCustomer(appClient, opts) {
  opts = opts || {};
  let payload;
  try { payload = buildCustomerPayload(appClient, opts); }
  catch (e) { return Promise.reject(Object.assign(new Error('payload_build_failed'), { code: 'payload', detail: e && e.message })); }

  if (opts.dryRun) return Promise.resolve({ ok: true, dryRun: true, payload: payload });
  if (config.mock) return Promise.resolve({ ok: true, mock: true, payload: payload, note: 'MOCK mode — nothing written to the catalog.' });

  const alias = rm.catalogAlias();
  return rm.rmPostAuthed('/api/' + alias + '/customer', payload).then(function (r) {
    // Catalog returns {RETURN:""} on success (empty RETURN = no error).
    const j = r.json || {};
    const ret = (j.RETURN != null) ? String(j.RETURN) : null;
    // Catalog signals success with an empty RETURN or a confirmation phrase
    // (e.g. "CUSTOMER RECORD CREATED"); errors come back as error-like text.
    const errish = ret && /error|fail|invalid|duplicate|already\s*exist|is required|limit of|denied|not\s*creat|cannot|missing/i.test(ret);
    const success = r.status >= 200 && r.status < 300 && !errish;
    return {
      ok: success,
      status: r.status,
      cid: payload.C_CID,
      slsId: payload.C_SLSID,
      name: payload.C_NAME,
      rollmasterReturn: ret,
      payload: payload,
    };
  });
}

// --- A single, clearly-labeled TEST customer so the write path can be verified
// inside Catalog before anything fires automatically. ---
function createTestCustomer(opts) {
  opts = opts || {};
  const stamp = new Date().toISOString().slice(5, 16).replace(/[-T:]/g, ''); // MMDDHHMM
  const testClient = {
    firstName: 'Blue Heron App',
    lastName: 'ZZTEST',
    companyName: '',
    email: 'hello@blueheron.example',
    phone: '704-555-0' + stamp.slice(-3),
    propertyAddress: '123 Test St, Wilmington, NC 28401',
    assignedSalesperson: opts.slsId ? '' : 'Marcus',
    referralType: 'Client Referral', // -> C_TERR = R1 (REFERRAL)
  };
  return createCustomer(testClient, Object.assign({ cid: ('ZZTEST' + stamp.slice(-2)).slice(0, 8), slsId: opts.slsId || 'JAS' }, opts));
}

// ===========================================================================
// QUOTE WRITE (Phase 2): app quote -> Catalog order in a QUOTE status.
// The frontend sends ALREADY-COMPUTED lines (it owns all pricing/waste/seam
// math); this layer never recomputes — it maps each line to a Catalog order
// line, resolving the catalog sequence (catseq) from the cached catalog.
// ===========================================================================
const rmCatalog = require('./rollmasterCatalog');

// Customer Type / lead -> Catalog JOB TYPE code (ordjobtype). Confirmed codes:
// R1 RESIDENTIAL, C1 COMMERCIAL, B1 BUILDER, P1 PROPERTY MGMT, etc.
const JOBTYPE_MAP = { residential: 'R1', commercial: 'C1', builder: 'B1', 'property mgmt': 'P1', 'property management': 'P1' };
function jobType(appClient, opts) {
  opts = opts || {};
  if (opts.jobType) return String(opts.jobType).slice(0, 2);
  const v = String((appClient && appClient.customerType) || '').trim().toLowerCase();
  return (v && JOBTYPE_MAP[v]) || 'R1'; // default Residential
}
// Order needs a real salesrep; House Account (HA) falls back to the owner (JAS).
function orderRep(appClient, opts) {
  opts = opts || {};
  if (opts.salesRep) return String(opts.salesRep).slice(0, 3);
  const id = slsId(appClient);
  return id === 'HA' ? (opts.defaultRep || 'JAS') : id;
}
// Pull the created quote/order number out of the create response (field varies).
// Quote responses use QMO_ORDNO; order responses use DMO_ORDNO.
function findOrderNo(resp) {
  if (!resp || typeof resp !== 'object') return '';
  const keys = ['QMO_ORDNO', 'DMO_ORDNO', 'QMH_QRDNO', 'DMH_ORDNO', 'DMH_QRDNO', 'DMH_ORDER', 'ORDNO', 'DMO_ORDER'];
  for (let i = 0; i < keys.length; i++) { if (resp[keys[i]] != null && String(resp[keys[i]]).trim()) return String(resp[keys[i]]).trim(); }
  // last resort: any key containing ORDNO/QRDNO with a value
  const k = Object.keys(resp).find(function (x) { return /ORDNO|QRDNO/.test(x) && String(resp[x]).trim(); });
  return k ? String(resp[k]).trim() : '';
}
function money9(n) { const x = Math.round((Number(n) || 0) * 100) / 100; return String(x); }

// Build the order-header form (POST /order).
function buildOrderHeader(appClient, opts) {
  opts = opts || {};
  const addr = parseAddress(appClient);
  const name = customerName(appClient);
  const payload = {
    company: opts.company || config.rollmaster.company || '1',
    branch: opts.branch || config.rollmaster.branch || '1',
    ordcustid: opts.cid || genCID(appClient, opts),
    ordsalesrep1: orderRep(appClient, opts),
    ordjobtype: jobType(appClient, opts),
    ordstatuscode: opts.quoteStatus || config.rollmaster.quoteStatus || 'Q-MEASURED',
    shname: name,
  };
  // The option name (e.g. "Captiva LVP") is the Catalog job-location Building.
  const bld = String((opts && opts.building) || '').replace(/\s+/g, ' ').trim().slice(0, 30);
  if (bld) (config.rollmaster.buildingFields || []).forEach(function (k) { payload[k] = bld; });
  if (addr.C_ADDR1) payload.shaddr1 = addr.C_ADDR1.slice(0, 30);
  if (addr.C_CITY) payload.shcity = addr.C_CITY.slice(0, 30);
  if (addr.C_STATE) payload.shstate = addr.C_STATE;
  if (addr.C_ZIPCD) payload.shzip = addr.C_ZIPCD;
  const phone = formatPhone(appClient && appClient.phone);
  if (phone) payload.phone1 = phone;
  const email = String((appClient && appClient.email) || '').trim();
  if (email) payload.email = email.slice(0, 100);
  return payload;
}

// Map ONE computed room/extra line to a Catalog order-line form, resolving
// catseq. Returns { ok, line, match, reason } — ok:false when no catalog match.
function buildLine(order, item, opts) {
  opts = opts || {};
  const qty = Number(item.qty) || 0;
  const price = Number(item.matUnitRetail != null ? item.matUnitRetail : item.mat) || 0;
  const labTotal = Number(item.lab) || 0;
  // A product the team typed in (not in the catalog) has no catalog line to send; it must never be guessed at by name.
  if (item.custom || /^custom/i.test(String(item.catseq || ''))) return { ok: false, reason: 'not_in_rollmaster', item: item, match: null };
  const match = (item.catseq)
    ? { catseq: String(item.catseq), confident: true, style: item.style, color: item.color, manufacturer: item.mfr, score: 99 }
    : rmCatalog.matchCatseq(item.mfr, item.style, item.color);
  if (!match || !match.catseq) return { ok: false, reason: 'no_catalog_match', item: item, match: match || null };
  // Carpet is measured in LF but sold/priced in SY; the app sends sale-unit qty
  // (what it priced on). Send it as the SALE quantity and let Catalog derive the
  // work quantity from the catalog width. Price is the app's unit price so the line
  // total mirrors the app exactly. Labor is NOT folded here — in the catalog labor is
  // its own catalog line (PC "L1"), added separately.
  const line = {
    company: opts.company || config.rollmaster.company || '1',
    branch: opts.branch || config.rollmaster.branch || '1',
    quote: order,
    ordlseq: String(match.catseq).slice(0, 13),
    ordlsqty: money9(qty),       // sale quantity (what the app priced)
    ordlwqty: money9(item.workQty != null ? item.workQty : qty), // work quantity (LF for carpet; defaults to sale qty)
    ordlprice: money9(price),    // app's unit price -> exact mirror
    taxable: item.taxable === false ? 'N' : 'Y',
  };
  return { ok: true, line: line, match: match, item: item, labTotal: labTotal };
}

const laborMap = require('./laborMap');

// Catalog prices labor on the catalog item but does NOT auto-apply it on a
// quoteline write, so we read each labor item's price (productpagedetails) and
// send it as ordlprice. Cached in-memory (labor rates change rarely).
const laborPriceCache = {}; // catseq -> labor UNIT COST (CAT_UNITCOST)
function getLaborPrice(catseq) {
  const key = String(catseq);
  if (laborPriceCache[key] != null) return Promise.resolve(laborPriceCache[key]);
  return rmCatalog.unitCost(catseq).then(function (n) {
    if (n != null) laborPriceCache[key] = n;
    return n;
  }).catch(function () { return null; });
}
// Cost -> sell at a gross margin %. e.g. cost 10 at 46% -> 18.52.
function sellAtMargin(cost, marginPct) {
  const m = Number(marginPct);
  if (!isFinite(cost)) return cost;
  if (!isFinite(m) || m <= 0 || m >= 100) return cost;
  return cost / (1 - m / 100);
}

// Build a LABOR quote-line: catseq + quantity, NO price (Catalog prices labor
// from its own rates). taxable Y.
function buildLaborLine(catseq, qty, opts) {
  opts = opts || {};
  if (!catseq) return null;
  return {
    company: opts.company || config.rollmaster.company || '1',
    branch: opts.branch || config.rollmaster.branch || '1',
    quote: '',
    ordlseq: String(catseq).slice(0, 13),
    ordlsqty: money9(qty),
    ordlwqty: money9(qty),
    taxable: 'Y',
  };
}

// Expand one room into its Catalog lines: material + install + demo + furniture.
// Labor quantity = the room's sale quantity (SY for carpet, SF for hard surface).
function planRoom(r, opts) {
  const out = [];
  if (!r.clientSupplied) out.push({ kind: 'material', name: r.productName || ((r.mfr || '') + ' ' + (r.style || '')).trim(), src: r, built: buildLine('', r, opts) });   // the client has the tile: labor only
  const lq = Number(r.laborQty != null ? r.laborQty : r.qty) || 0;
  if (lq > 0 && r.ftype) {
    const inst = laborMap.installCatseq(r.ftype, r.install);
    const iq = Number(r.installQty) > 0 ? Number(r.installQty) : lq;   // install: the SF bought (full cartons); removal / furniture: the measured floor
    if (inst) out.push({ kind: 'labor', name: 'Install — ' + (r.install || r.ftype), src: r, built: labBuilt(inst, iq, opts) });
    else if (r.install) out.push({ kind: 'labor', name: 'Install — ' + r.install, src: r, built: { ok: false, reason: 'no_install_labor_match' } });
    const demo = laborMap.demoCatseq(r.ftype, r.demo);
    if (demo) out.push({ kind: 'labor', name: 'Tear out — ' + r.demo, src: r, built: labBuilt(demo, lq * laborMap.demoQtyFactor(r.ftype, r.demo), opts) });   // a per-square-foot demo item on a carpet (square yard) quote is sent in square feet
    else if (r.demo && r.demo !== 'None') out.push({ kind: 'labor', name: 'Tear out — ' + r.demo, src: r, built: { ok: false, reason: 'no_demo_labor_match' } });
    if (r.furniture) { const f = laborMap.furnitureCatseq(r.ftype); if (f) out.push({ kind: 'labor', name: 'Move furniture', src: r, built: labBuilt(f, lq, opts) }); }
  }
  // Appliances to move: one MOVE APPLIANCE labor line, quantity = number of appliances (hard surface only)
  const an = Math.max(0, Math.min(50, parseInt(r.appliances, 10) || 0));
  if (an > 0 && r.ftype) { const a = laborMap.applianceCatseq(r.ftype); if (a) out.push({ kind: 'labor', name: 'Move appliances (' + an + ')', qty: an, src: r, built: labBuilt(a, an, opts) }); }
  return out;
}
const RR_LABOR_RE = { serging: /serg/i, runnerInstall: /runner\s*-?\s*install/i, runnerTemplate: /runner\s*-?\s*template/i };   // runner / rug labor, found by name (carpet labor L1 first)
function rrLaborCatseq(kind) {
  try { const it = rmCatalog.findLaborByRe('L1', RR_LABOR_RE[kind]) || rmCatalog.findLaborAny(RR_LABOR_RE[kind], ['L1']); return it ? (it.catseq || it.q || null) : null; } catch (e) { return null; }
}
function subfloorLaborCatseq(kind) {   // particle board replacement labor, found by name in any labor list
  const res = kind === 'subfloorRemove' ? [/remove\s*-?\s*additional\s*sub\s*-?\s*floor/i, /additional\s*sub\s*-?\s*floor/i] : [/install\s*-?\s*sub\s*-?\s*floor/i];
  for (let i = 0; i < res.length; i++) { try { const it = rmCatalog.findLaborAny(res[i]); if (it) return it.catseq || it.q || null; } catch (e) { /* not in the catalog */ } }
  return null;
}
// Oak shoe mold (instead of quarter round or primed shoe mold): labor, product code REFINISH (L8), style INSTALL OAK SHOE MOLD —
// the same Catalog item the app prices it from; the technician provides the oak, so the one price covers material and labor.
function oakShoeLaborCatseq() {
  try {
    const it = rmCatalog.findExact('L8', 'INSTALL OAK SHOE MOLD') || rmCatalog.findLaborByRe('L8', /install\s*-?\s*oak\s*shoe/i);
    return it ? (it.catseq || it.q || null) : (require('./laborMap').CATALOG.L8['INSTALL OAK SHOE MOLD'] || null);
  } catch (e) { return null; }
}
function backerLaborCatseq() {   // tile backer board labor, found by name (tile labor list first)
  try { const it = rmCatalog.findLaborAny(/backer/i, ['L4']); return it ? (it.catseq || it.q || null) : null; } catch (e) { return null; }
}
function labBuilt(catseq, qty, opts) { const l = buildLaborLine(catseq, qty, opts); return l ? { ok: true, line: l, match: { catseq: catseq, confident: true } } : { ok: false, reason: 'no_catseq' }; }

// Create (or dry-run) a Catalog QUOTE from a computed app quote.
// payload: { client, rooms:[{mfr,style,color,unit,qty,matUnitRetail,lab,catseq?}],
//            extras:[{label,mat,lab,mfr?,style?,color?}], projectName, totals }
function createQuote(payload, opts) {
  opts = opts || {};
  payload = payload || {};
  const client = payload.client || {};
  const rooms = Array.isArray(payload.rooms) ? payload.rooms : [];
  const extras = Array.isArray(payload.extras) ? payload.extras : [];
  if (opts.quoteStatus == null && payload.quoteStatus) opts.quoteStatus = payload.quoteStatus;
  if (opts.cid == null && client.rmCid) opts.cid = client.rmCid;
  if (opts.building == null && payload.building) opts.building = payload.building;

  // Ensure the Catalog CUSTOMER exists first (salespeople never touch Catalog).
  // If the client has no Catalog id yet, create the customer and use its CID.
  function ensureCustomer() {
    if (opts.cid) return Promise.resolve({ cid: opts.cid, created: false });
    if (opts.dryRun || config.mock) { opts.cid = genCID(client, opts); return Promise.resolve({ cid: opts.cid, created: false }); }
    return createCustomer(client, opts).then(function (res) {
      opts.cid = (res && res.cid) || genCID(client, opts);
      return { cid: opts.cid, created: !!(res && res.ok), customerReturn: res && res.rollmasterReturn };
    }).catch(function () { opts.cid = genCID(client, opts); return { cid: opts.cid, created: false }; });
  }

  return ensureCustomer().then(function (cust) {
  const header = buildOrderHeader(client, opts);

  const stairs = payload.stairs || {};         // { carpet, lvt, laminate, hardwood } step counts
  const laborExtras = Array.isArray(payload.laborExtras) ? payload.laborExtras : []; // [{kind, qty}]

  // Plan every line up front so a dry-run shows exactly what will post.
  const planned = [];
  // rooms -> material + install/demo/furniture labor
  rooms.forEach(function (r) { planRoom(r, opts).forEach(function (p) { planned.push(p); }); });
  // material extras (pad, trim) that carry a product
  extras.forEach(function (e) {
    if (e.catseq || e.style) planned.push({ kind: 'extra', name: e.label || e.style, src: e, built: buildLine('', e, opts) });
    else planned.push({ kind: 'extra', name: e.label, src: e, built: { ok: false, reason: 'non_catalog_extra', item: e } });
  });
  // stairs labor lines (per flooring type, qty = step count)
  Object.keys(stairs).forEach(function (ft) {
    const n = Number(stairs[ft]) || 0; if (n <= 0) return;
    const cs = laborMap.stairsCatseq(ft);
    planned.push({ kind: 'labor', name: 'Stairs (' + ft + ') x' + n, src: { ftype: ft }, built: labBuilt(cs, n, opts) });
  });
  // named labor extras (quarter round, shoe mold, caulk & paint, bleach, etc.)
  laborExtras.forEach(function (x) {
    const cs = laborMap.EXTRA[x.kind] || (RR_LABOR_RE[x.kind] ? ((/^\d{4,}$/.test(String(x.catseq || '')) ? String(x.catseq) : null) || rrLaborCatseq(x.kind)) : null) || (x.kind === 'backerBoard' ? (/^\d{4,}$/.test(String(x.catseq || '')) ? String(x.catseq) : backerLaborCatseq()) : null)
      || (x.kind === 'oakShoeMold' ? oakShoeLaborCatseq() : null)
      || ((x.kind === 'subfloorRemove' || x.kind === 'subfloorInstall') ? (/^\d{4,}$/.test(String(x.catseq || '')) ? String(x.catseq) : subfloorLaborCatseq(x.kind)) : null);   // particle board replacement: found by name   // serging (runner / rug edges) is found by name in the carpet labor list
    const qn = Number(x.qty) || 0;
    if (cs && qn > 0) planned.push({ kind: 'labor', name: x.kind + ' x' + qn, src: x, built: labBuilt(cs, qn, opts) });
    else planned.push({ kind: 'labor', name: x.kind, src: x, built: { ok: false, reason: 'no_labor_extra_match' } });
  });

  // Minimum labor: installers are guaranteed a minimum pay. When the labor cost is short, ONE line per group
  // goes in on that labor category's MISC item (e.g. L7 "LVT MISC / LVT LABOR"), found by name in the Catalog
  // catalog. The line's COST must equal the shortfall (minimum - labor cost already on the quote) and its sale
  // price is that shortfall marked up by the job margin (computed by the app). NEVER use L9 "MINIMUM CHARGE":
  // that item is the minimum charge for REPAIR jobs. If the category has no MISC item we skip the line and warn.
  const minLaborNotes = [];
  const minLaborLines = [];
  // minimum labor top-ups, and set-price labor (carpet re-stretch: a price per room / hallway), each posted on the flooring's MISC labor item
  const fixedList = (Array.isArray(payload.minLabor) ? payload.minLabor : []).map(function (x) { return { x: x, fixed: false }; })
    .concat((Array.isArray(payload.fixedLabor) ? payload.fixedLabor : []).map(function (x) { return { x: x, fixed: true }; }));
  fixedList.forEach(function (it) {
    const x = it.x;
    const amt = Number(x && x.amount);
    if (!(amt > 0)) return;
    const shortfall = Number(x && x.cost) > 0 ? Number(x.cost) : null;
    const label = x.label ? String(x.label).slice(0, 40) : '';
    const nm = it.fixed ? (label || 'Labor') : 'Minimum labor charge' + (label ? ' - ' + label : '');
    let cs = null;
    try {
      const code = laborMap.FTYPE_LABOR_CODE[x.ftype];
      const it = code ? require('./rollmasterCatalog').findMiscLabor(code) : null;
      if (it && (it.catseq || it.q)) cs = it.catseq || it.q;
    } catch (e) { cs = null; }
    if (!cs) {
      planned.push({ kind: 'labor', name: nm + ' $' + amt.toFixed(2) + (shortfall ? ' (cost $' + shortfall.toFixed(2) + ')' : '') + ' - no MISC labor item found in the catalog; add it by hand on the ' + (laborMap.FTYPE_LABOR_CODE[x.ftype] || 'labor') + ' MISC item', src: x, built: { ok: false, reason: 'no_misc_labor_item' } });
      return;
    }
    const line = {
      company: opts.company || config.rollmaster.company || '1',
      branch: opts.branch || config.rollmaster.branch || '1',
      quote: '',
      ordlseq: String(cs).slice(0, 13),
      ordlsqty: money9(1),
      ordlwqty: money9(1),
      ordlprice: money9(amt),
      taxable: 'Y',
    };
    const p = { kind: 'labor', name: nm, fixedPrice: true, minLabor: !it.fixed, setPrice: it.fixed, laborPrice: amt, qty: 1, shortfall: shortfall, src: x, built: { ok: true, line: line, match: { catseq: line.ordlseq, confident: true } } };
    planned.push(p);
    minLaborLines.push(p);
  });

  // Tax-exempt (commercial) quote: every line is posted non-taxable.
  if (payload.taxExempt === true) planned.forEach(function (p) { if (p.built && p.built.ok && p.built.line) p.built.line.taxable = 'N'; });

  const matchedAll = planned.filter(function (p) { return p.built.ok; });
  let matched = matchedAll;

  // Enrich labor lines with Catalog's labor price (read from the catalog and
  // sent as ordlprice, since the write won't auto-price). Material lines already
  // carry the app's price.
  const laborLines = matchedAll.filter(function (p) { return p.kind === 'labor' && !p.fixedPrice; });
  const uniqueCats = Array.from(new Set(laborLines.map(function (p) { return p.built.line.ordlseq; })));
  const priceChain = uniqueCats.reduce(function (ch, cs) { return ch.then(function () { return getLaborPrice(cs); }); }, Promise.resolve())
    .then(function () { return applyMinLaborCost(minLaborLines, minLaborNotes); });

  return priceChain.then(function () {
    // Labor priced from COST + the quote's margin, same as material.
    const marginPct = (opts && opts.margin != null) ? Number(opts.margin) : null;
    laborLines.forEach(function (p) {
      const cost = laborPriceCache[p.built.line.ordlseq];
      if (cost != null) { const sell = sellAtMargin(cost, marginPct); p.built.line.ordlprice = money9(sell); p.laborPrice = sell; p.laborCost = cost; }
    });

    // CONSOLIDATE: one Catalog line per product / labor item instead of one per room.
    // Lines merge when they share the same catalog item, unit price and taxability;
    // quantities are summed, so the line total equals the sum of the room lines.
    // Materials/extras are listed first, then labor (stable order otherwise).
    (function () {
      const byKey = new Map(); const merged = [];
      matchedAll.forEach(function (p) {
        const l = p.built.line;
        const key = [p.kind === 'labor' ? 'L' : 'M', l.ordlseq, l.ordlprice == null ? '' : String(l.ordlprice), l.taxable].join('|');
        const hit = byKey.get(key);
        if (!hit) { const c = Object.assign({}, p, { built: Object.assign({}, p.built, { line: Object.assign({}, l) }) }); byKey.set(key, c); merged.push(c); return; }
        const hl = hit.built.line;
        hl.ordlsqty = money9((Number(hl.ordlsqty) || 0) + (Number(l.ordlsqty) || 0));
        hl.ordlwqty = money9((Number(hl.ordlwqty) || 0) + (Number(l.ordlwqty) || 0));
      });
      matched = merged.filter(function (p) { return p.kind !== 'labor'; }).concat(merged.filter(function (p) { return p.kind === 'labor'; }));
    })();

    const summary = {
      consolidatedLineCount: matched.length,
      notes: minLaborNotes,
      header: header,
      plannedLineCount: planned.length,
      matchedCount: matched.length,
      unmatchedCount: planned.length - matched.length,
      lines: planned.map(function (p) {
        return p.built.ok
          ? { kind: p.kind, name: p.name, catseq: p.built.match.catseq, confident: !!p.built.match.confident, taxable: p.built.line ? p.built.line.taxable : undefined, qty: p.qty != null ? p.qty : (p.src.qty || p.src.laborQty), price: (p.kind === 'labor' ? (p.laborPrice != null ? p.laborPrice : 'n/a') : p.src.matUnitRetail) }
          : { kind: p.kind, name: p.name, matched: false, reason: p.built.reason };
      }),
    };

    if (opts.dryRun) return { ok: true, dryRun: true, cid: opts.cid, summary: summary };
    if (config.mock) return { ok: true, mock: true, cid: opts.cid, summary: summary, note: 'MOCK mode — nothing written to the catalog.' };

    return postQuote(header, matched, summary, opts).then(function (res) {
      if (res && typeof res === 'object') { res.cid = opts.cid; res.customerCreated = !!(cust && cust.created); }
      return res;
    });
  });
  }); // close ensureCustomer().then
}

// Minimum-labor lines go on a MISC item whose catalog cost is a placeholder (Catalog can't take a cost on a
// quoteline write). Make the line's COST equal the shortfall by choosing qty = shortfall / item cost and
// unit price = sale / qty (so the line total is still the sale amount). If the item cost is unknown/zero we
// keep qty 1 and tell the user to key the cost in by hand.
function applyMinLaborCost(lines, notes) {
  return lines.reduce(function (ch, p) {
    return ch.then(function () {
      if (!p.shortfall) return null;
      return getLaborPrice(p.built.line.ordlseq).then(function (c0) {
        const sale = p.laborPrice;
        if (c0 != null && c0 > 0) {
          const qty = p.shortfall / c0;
          p.built.line.ordlsqty = money9(qty);
          p.built.line.ordlwqty = money9(qty);
          p.built.line.ordlprice = money9(sale / qty);
          p.qty = qty; p.laborCost = p.shortfall;
          const drift = Math.abs(Number(p.built.line.ordlsqty) * Number(p.built.line.ordlprice) - sale);
          if (drift >= 0.1) notes.push(p.name + ': Catalog rounds unit prices to cents, so this line totals about $' + drift.toFixed(2) + ' off $' + sale.toFixed(2) + '. Catalog\'s total is the one to quote.');
        } else {
          notes.push(p.name + ': posted as 1 x $' + sale.toFixed(2) + ' on the MISC item. Set that line\'s unit cost to $' + p.shortfall.toFixed(2) + ' in the catalog so the labor cost shows the minimum.');
        }
      });
    });
  }, Promise.resolve());
}

// Post the quote header then each matched line (separated out so createQuote can
// finish its async labor-price enrichment first).
function postQuote(header, matched, summary, opts) {
  const alias = rm.catalogAlias();
  // 1) create the QUOTE header (POST /quote — a real Catalog quote, not an order)
  // The Building fields are best-effort: if Catalog rejects the header because of
  // them, nothing was created yet, so re-send without them (the quote must still go).
  const bFields = (config.rollmaster.buildingFields || []).filter(function (k) { return header[k] != null; });
  let buildingState = bFields.length ? { sent: header[bFields[0]], fields: bFields, accepted: true } : null;
  const hdrPost = rm.rmPostAuthed('/api/' + alias + '/quote', header).catch(function (e) {
    if (!bFields.length) throw e;
    const h2 = Object.assign({}, header); bFields.forEach(function (k) { delete h2[k]; });
    buildingState.accepted = false; buildingState.error = (e && (e.code || e.status)) || 'error';
    return rm.rmPostAuthed('/api/' + alias + '/quote', h2);
  });
  return hdrPost.then(function (hr) {
    let hj = hr.json;
    if (Array.isArray(hj)) hj = hj[0] || {};
    else if (hj && Array.isArray(hj.data)) hj = hj.data[0] || {};
    const quoteNo = findOrderNo(hj);
    if (!quoteNo) {
      return { ok: false, stage: 'header', status: hr.status, response: hr.json, note: 'Quote created but quote number not found in response.' };
    }
    // 2) add each matched line sequentially (rmPostAuthed is already serialized)
    const results = [];
    let chain = Promise.resolve();
    matched.forEach(function (p) {
      chain = chain.then(function () {
        const line = Object.assign({}, p.built.line, { quote: quoteNo });
        return rm.rmPostAuthed('/api/' + alias + '/quoteline', line).then(function (lr) {
          const arr = Array.isArray(lr.json) ? lr.json[0] : lr.json;
          results.push({ kind: p.kind, name: p.name, catseq: p.built.match.catseq, lnnum: arr && (arr.LINE || arr.QMI_LNNUM) || null, status: 'ok' });
        }).catch(function (e) {
          results.push({ kind: p.kind, name: p.name, catseq: p.built.match.catseq, status: 'error', reason: e.code || 'error', detail: (e && e.detail) || null });
        });
      });
    });
    return chain.then(function () {
      // Read the quote back so the app can show Catalog's AUTHORITATIVE price.
      // Catalog prices every line from its own dealer cost + the customer's
      // margin (not exposed to look up ahead of time), so the quote it returns is
      // the real number — the app displays this, guaranteeing an exact match.
      const co = encodeURIComponent(config.rollmaster.company || '1');
      const br = encodeURIComponent(config.rollmaster.branch || '1');
      const qq = encodeURIComponent(quoteNo);
      return Promise.all([
        rm.rmGetAuthed('/api/' + alias + '/quote?company=' + co + '&branch=' + br + '&quote=' + qq).then(function (r) { return r.json; }).catch(function () { return null; }),
        rm.rmGetAuthed('/api/' + alias + '/quoteline?company=' + co + '&branch=' + br + '&quote=' + qq).then(function (r) { return r.json; }).catch(function () { return null; }),
      ]).then(function (rb) {
        let qh = rb[0]; if (Array.isArray(qh)) qh = qh[0] || {};
        const num = function (v) { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : null; };
        const jobTotal = qh ? num(qh.QMH_JOBTOTAL) : null;      // incl. tax
        const subtotal = qh ? (num(qh.QMH_ORDTOT) != null ? num(qh.QMH_ORDTOT) : num(qh.QMH_SUBTOTAL)) : null;
        let ls = rb[1]; if (!Array.isArray(ls)) ls = ls ? [ls] : [];
        const rmLines = ls.map(function (l) {
          return { lnnum: l.QMI_LNNUM, catseq: l.QMI_CAT_SEQUENCE, pc: l.QMI_PRODCODE, style: l.QMI_STYLE, color: l.QMI_COLOR, sqty: num(l.QMI_SQUANTITY), price: num(l.QMI_PRICE), total: num(l.QMI_TOTAL), tax: num(l.QMI_TAX) };
        });
        // Which header field(s) hold the Building in the catalog's own record (for verification).
        const bRead = {};
        if (qh && typeof qh === 'object') Object.keys(qh).forEach(function (k) { if (/BUILD|BLDG/i.test(k)) bRead[k] = qh[k]; });
        if (buildingState) buildingState.readback = bRead;
        const fr = finishResult(quoteNo, header, results, summary, hj, jobTotal, { subtotal: subtotal, lines: rmLines });
        fr.building = buildingState;
        return fr;
      });
    });
  });
}
function finishResult(quoteNo, header, results, summary, hj, jobTotal, readback) {
  return {
    ok: true,
    quoteNo: quoteNo,
    header: header,
    jobTotal: jobTotal || null,
    rmSubtotal: (readback && readback.subtotal != null) ? readback.subtotal : null,
    rmLines: (readback && readback.lines) || null,
    linesPosted: results.filter(function (r) { return r.status === 'ok'; }).length,
    lineErrors: results.filter(function (r) { return r.status !== 'ok'; }).length,
    results: results,
    unmatched: summary.lines.filter(function (l) { return l.matched === false; }),
    notes: summary.notes || [],
    quoteResponse: hj,
  };
}

module.exports = {
  createCustomer, createTestCustomer, buildCustomerPayload,
  genCID, customerName, parseAddress, formatPhone, slsId, stateAbbr, leadTerr,
  createQuote, buildOrderHeader, buildLine, jobType, orderRep, planRoom,
};
