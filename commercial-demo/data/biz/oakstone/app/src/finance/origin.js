'use strict';
/**
 * Finance runs on its OWN ORIGIN (a dedicated subdomain, e.g. https://finance.oakandstone.example),
 * served by the same server as Liberty OS but strictly separated by host name:
 *
 *   finance host  → serves ONLY the Finance page, the Finance API, /api/health and two icon files. Never the
 *                   main app, quote pages, photos, backups or any other route.
 *   any other host → never serves Finance: /api/finance/* is "not found", /finance redirects to the finance host.
 *
 * The browser's same-origin policy then keeps the main app (and anything injected into it) from reading Finance
 * pages or responses, and from using Finance's sign-in cookie:
 *   - the session is a host-only cookie (__Host- prefix: Secure, Path=/, no Domain → only the finance host gets it,
 *     and no sibling subdomain can set or overwrite it), HttpOnly (page scripts cannot read it), SameSite=Strict;
 *   - every Finance API request must carry the header "X-Oak & Stone-Finance: 1" (another origin cannot send it without
 *     a CORS preflight, which is refused), must come from the finance origin (Origin header) and, when the browser
 *     says so, from the same origin (Sec-Fetch-Site);
 *   - no CORS headers are ever sent from the finance host; responses carry Cross-Origin-Resource-Policy:
 *     same-origin and Cross-Origin-Opener-Policy: same-origin; the page has a strict Content-Security-Policy.
 *
 * FINANCE_ORIGIN (Render → Environment) names the finance origin. Without it — or with an unsafe value — Finance
 * is switched off (fails closed). Plain http is accepted only for local test host names.
 */
const crypto = require('crypto');

function hostOf(req) { return String((req && req.headers && req.headers.host) || '').trim().toLowerCase(); }
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\]|[a-z0-9.-]+\.localhost|[a-z0-9.-]+\.test)$/i;

let cached = null, cachedRaw = null;
/** { configured, origin, host, secure, problem } */
function config() {
  const raw = String(process.env.FINANCE_ORIGIN || '').trim();
  if (cached && cachedRaw === raw) return cached;
  cachedRaw = raw;
  const bad = function (p) { return (cached = { configured: false, problem: p }); };
  if (!raw) return bad('FINANCE_ORIGIN is not set. Finance needs its own web address (see FINANCE.md → "Finance address").');
  let u; try { u = new URL(raw); } catch (e) { return bad('FINANCE_ORIGIN is not a valid web address.'); }
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash || u.username || u.password) return bad('FINANCE_ORIGIN must be only scheme and host, like https://finance.example.com');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOCAL.test(u.hostname))) return bad('FINANCE_ORIGIN must use https.');
  const main = String(process.env.PUBLIC_BASE_URL || '').trim();
  try { if (main && new URL(main).host.toLowerCase() === u.host.toLowerCase()) return bad('FINANCE_ORIGIN must be a different address from the main app (PUBLIC_BASE_URL).'); } catch (e) { /* ignore a malformed PUBLIC_BASE_URL */ }
  return (cached = { configured: true, origin: u.origin, host: u.host.toLowerCase(), secure: u.protocol === 'https:', problem: null });
}

/** Split a Host value into a normalized { name, port }: lower case, trailing dots removed, port as a number, the
 *  scheme's default port dropped. null if it cannot be parsed. */
function splitHost(h, secure) {
  const m = /^(\[[0-9a-f:.]+\]|[^:\[\]]*)(?::(\d{1,5}))?$/i.exec(String(h || '').trim().toLowerCase());
  if (!m) return null;
  const name = m[1].replace(/\.+$/, '');
  let port = m[2] != null ? parseInt(m[2], 10) : (secure ? 443 : 80);
  if (m[2] != null && String(port) !== m[2] && !/^0+\d/.test(m[2])) return null;
  return { name: name, port: port };
}
/**
 * 'exact'   — the request is for the finance origin, written exactly as configured (only this is served).
 * 'variant' — it names the finance host name in another spelling (trailing dot, explicit or zero-padded port, another
 *             port). Refused with 421 — never passed on to the main app, and never served as Finance (it would be a
 *             different browser origin).
 * null      — not the finance host name.
 */
function hostKind(req) {
  const c = config(); if (!c.configured) return null;
  const raw = hostOf(req);
  if (raw === c.host) return 'exact';
  const want = splitHost(c.host, c.secure), got = splitHost(raw, c.secure);
  if (got && want && got.name === want.name) return 'variant';
  if (!got && raw.replace(/[.:\d]+$/, '') === want.name) return 'variant';
  return null;
}
function isFinanceHost(req) { return hostKind(req) !== null; }
/** The client address for lockouts and rate limits: the RIGHTMOST X-Forwarded-For entry (the one Render's proxy adds;
 *  anything to its left is whatever the client sent), else the socket address. */
function clientIp(req) {
  const parts = String((req.headers && req.headers['x-forwarded-for']) || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : ((req.socket && req.socket.remoteAddress) || 'unknown');
}

// ---------- the session cookie ----------
function cookieName() { return config().secure ? '__Host-lfsfin' : 'lfsfin'; }
function cookieAttrs() { return 'Path=/; HttpOnly; SameSite=Strict' + (config().secure ? '; Secure' : ''); }
function setCookie(token) { return cookieName() + '=' + token + '; ' + cookieAttrs(); }
function clearCookie() { return cookieName() + '=; ' + cookieAttrs() + '; Max-Age=0'; }
/** The session token from the request's Cookie header. If the name appears more than once (cookie tossing), none is trusted. */
function readCookie(req) {
  const name = cookieName();
  const found = String((req.headers && req.headers.cookie) || '').split(';').map(function (s) { return s.trim(); }).filter(function (s) { return s.indexOf(name + '=') === 0; });
  if (found.length !== 1) return '';
  const v = found[0].slice(name.length + 1);
  return /^[A-Za-z0-9_-]{20,100}$/.test(v) ? v : '';
}

// ---------- request integrity (every /api/finance request on the finance host) ----------
/** null when the request may proceed, otherwise a short reason (never sent with any data). */
function requestProblem(req) {
  const c = config();
  if (String(req.headers['x-liberty-finance'] || '') !== '1') return 'missing_header';
  const origin = req.headers.origin;
  if (origin != null && origin !== c.origin) return 'cross_origin';
  const site = req.headers['sec-fetch-site'];
  if (site != null && site !== 'same-origin') return 'cross_site';
  return null;
}

// ---------- headers ----------
function baseHeaders() {
  const h = {
    'Cache-Control': 'no-store, max-age=0', 'Pragma': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow', 'X-Frame-Options': 'DENY', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()', 'Vary': 'Origin, Cookie',
  };
  if (config().secure) h['Strict-Transport-Security'] = 'max-age=31536000';   // this host only (no includeSubDomains: other subdomains are not ours to decide)
  return h;
}
/** Headers for the Finance page: its only script is allowed by hash (no 'unsafe-inline' scripts, no outside sources). */
function pageHeaders(html) {
  const m = String(html).match(/<script>([\s\S]*?)<\/script>/);
  const hash = m ? "'sha256-" + crypto.createHash('sha256').update(m[1], 'utf8').digest('base64') + "'" : "'none'";
  return Object.assign(baseHeaders(), { 'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; script-src " + hash + "; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; manifest-src 'none'; worker-src 'none'" });
}

module.exports = { config: config, isFinanceHost: isFinanceHost, hostKind: hostKind, clientIp: clientIp, hostOf: hostOf, cookieName: cookieName, setCookie: setCookie, clearCookie: clearCookie, readCookie: readCookie,
  requestProblem: requestProblem, baseHeaders: baseHeaders, pageHeaders: pageHeaders, _reset: function () { cached = null; cachedRaw = null; } };
