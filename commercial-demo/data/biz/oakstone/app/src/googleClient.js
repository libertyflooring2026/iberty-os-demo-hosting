'use strict';
/**
 * Google Calendar client — the ONLY place that talks to Google.
 * Phase 1: one-way sync Oak & Stone -> Google (create / update / cancel).
 * Zero dependencies (built-in https). Secrets come from env, stay server-side,
 * and are never returned to the browser or logged.
 *
 * Mock mode (GOOGLE_MOCK=true, default) lets the whole connect+sync flow run
 * today without real Google credentials. /api/google/diagnostics flags mock.
 */
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL, URLSearchParams } = require('url');
const config = require('./config');
const logger = require('./logger');

const SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',   // create/update/delete events
  'https://www.googleapis.com/auth/calendar.readonly', // list the user's calendars
];

const TOKEN_FILE = path.join(__dirname, '..', '.google-tokens.json');

// ---- token persistence (server-side only) ----
function loadTokens() {
  try { return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch (e) { return null; }
}
function saveTokens(t) {
  try { fs.writeFileSync(TOKEN_FILE, JSON.stringify(t, null, 2)); } catch (e) { logger.error('token_save_failed'); }
}
function clearTokens() { try { fs.unlinkSync(TOKEN_FILE); } catch (e) {} }

// ---- mock store ----
const mock = { connected: false, email: 'hello@oakandstone.example', calendarId: 'primary', events: {}, seq: 1 };

// ---- tiny https JSON helper ----
function httpsRequest(method, urlStr, headers, bodyStr) {
  return new Promise(function (resolve, reject) {
    const u = new URL(urlStr);
    const req = https.request(u, { method: method, headers: headers, timeout: 15000 }, function (res) {
      let b = '';
      res.on('data', function (c) { b += c; });
      res.on('end', function () {
        let json = null; try { json = b ? JSON.parse(b) : null; } catch (e) {}
        if (res.statusCode >= 200 && res.statusCode < 300) resolve({ status: res.statusCode, json: json });
        else reject(Object.assign(new Error('google_http_' + res.statusCode), { code: 'google', status: res.statusCode, body: json }));
      });
    });
    req.on('timeout', function () { req.destroy(Object.assign(new Error('timeout'), { code: 'timeout' })); });
    req.on('error', function (e) { reject(Object.assign(e, { code: e.code || 'network' })); });
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

// ---- OAuth ----
function getAuthUrl() {
  if (config.mockGoogle) return { mock: true, url: '(mock) no real Google consent needed' };
  const g = config.google;
  if (!g.clientId || !g.redirectUri) return { error: 'not_configured', message: 'Set GOOGLE_CLIENT_ID and GOOGLE_REDIRECT_URI.' };
  const params = new URLSearchParams({
    client_id: g.clientId, redirect_uri: g.redirectUri, response_type: 'code',
    access_type: 'offline', prompt: 'consent', scope: SCOPES.join(' '),
  });
  return { url: 'https://accounts.google.com/o/oauth2/v2/auth?' + params.toString() };
}

function exchangeCode(code) {
  if (config.mockGoogle) { mock.connected = true; return Promise.resolve({ ok: true }); }
  const g = config.google;
  const body = new URLSearchParams({
    code: code, client_id: g.clientId, client_secret: g.clientSecret,
    redirect_uri: g.redirectUri, grant_type: 'authorization_code',
  }).toString();
  return httpsRequest('POST', 'https://oauth2.googleapis.com/token',
    { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }, body)
    .then(function (r) {
      const t = r.json || {};
      const tokens = {
        access_token: t.access_token, refresh_token: t.refresh_token,
        expiry: Date.now() + ((t.expires_in || 3600) * 1000), calendarId: g.calendarId || 'primary',
      };
      saveTokens(tokens);
      return fetchUserEmail(tokens).then(function (email) { tokens.email = email; saveTokens(tokens); return { ok: true }; });
    });
}

function fetchUserEmail(tokens) {
  return httpsRequest('GET', 'https://www.googleapis.com/oauth2/v2/userinfo',
    { Authorization: 'Bearer ' + tokens.access_token }, null)
    .then(function (r) { return (r.json && r.json.email) || null; }).catch(function () { return null; });
}

function ensureAccessToken() {
  if (config.mockGoogle) return Promise.resolve('mock-token');
  const tokens = loadTokens();
  if (!tokens) return Promise.reject(Object.assign(new Error('not_connected'), { code: 'not_connected' }));
  if (tokens.access_token && Date.now() < (tokens.expiry - 60000)) return Promise.resolve(tokens.access_token);
  // refresh
  const g = config.google;
  const body = new URLSearchParams({
    client_id: g.clientId, client_secret: g.clientSecret,
    refresh_token: tokens.refresh_token, grant_type: 'refresh_token',
  }).toString();
  return httpsRequest('POST', 'https://oauth2.googleapis.com/token',
    { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }, body)
    .then(function (r) {
      tokens.access_token = r.json.access_token; tokens.expiry = Date.now() + ((r.json.expires_in || 3600) * 1000);
      saveTokens(tokens); return tokens.access_token;
    });
}

function status() {
  if (config.mockGoogle) return Promise.resolve({ connected: mock.connected, email: mock.connected ? mock.email : null, calendarId: mock.calendarId, mock: true });
  const t = loadTokens();
  return Promise.resolve({ connected: !!t, email: t ? (t.email || null) : null, calendarId: t ? (t.calendarId || 'primary') : null, mock: false });
}

function listCalendars() {
  if (config.mockGoogle) return Promise.resolve([{ id: 'primary', summary: 'Primary' }, { id: 'install_cal', summary: 'Install Calendar' }]);
  return ensureAccessToken().then(function (tok) {
    return httpsRequest('GET', 'https://www.googleapis.com/calendar/v3/users/me/calendarList',
      { Authorization: 'Bearer ' + tok }, null);
  }).then(function (r) { return (r.json.items || []).map(function (c) { return { id: c.id, summary: c.summary }; }); });
}

function disconnect() {
  if (config.mockGoogle) { mock.connected = false; mock.events = {}; return Promise.resolve({ ok: true }); }
  clearTokens(); return Promise.resolve({ ok: true });
}

// ---- map a Oak & Stone event -> Google event resource ----
function toGoogleEvent(ev) {
  const tz = config.google.timeZone || 'America/New_York';
  const descLines = ['Oak & Stone Flooring Co.'];
  if (ev.assignedEmployeeName) descLines.push('Assigned employee: ' + ev.assignedEmployeeName);
  if (ev.assignedCrewName || ev.crewId) descLines.push('Installer/Crew: ' + (ev.assignedCrewName || ev.crewId));
  if (ev.quoteNo) descLines.push('Quote #' + ev.quoteNo);
  if (ev.jobNo) descLines.push('Job #' + ev.jobNo);
  if (ev.notes) descLines.push('', ev.notes);
  const g = {
    summary: (ev.typeLabel || ev.eventType) + ' — ' + (ev.clientName || 'Client'),
    location: ev.location || '',
    description: descLines.join('\n'),
    status: ev.status === 'CANCELLED' ? 'cancelled' : 'confirmed',
  };
  if (ev.allDay) {
    g.start = { date: (ev.startDateTime || '').slice(0, 10) };
    g.end = { date: (ev.endDateTime || ev.startDateTime || '').slice(0, 10) };
  } else {
    // absolute instant + IANA timezone -> Google shows the correct local time (no DST drift)
    g.start = { dateTime: ev.startDateTime, timeZone: tz };
    g.end = { dateTime: ev.endDateTime || ev.startDateTime, timeZone: tz };
  }
  return g;
}

// ---- create OR update by googleCalendarEventId ----
function syncEvent(ev) {
  const calendarId = ev.googleCalendarId || config.google.calendarId || 'primary';
  const gBody = toGoogleEvent(ev);
  if (config.mockGoogle) {
    if (!mock.connected) return Promise.reject(Object.assign(new Error('not_connected'), { code: 'not_connected' }));
    const id = ev.googleCalendarEventId || ('gmock_' + (mock.seq++));
    mock.events[id] = gBody;
    return Promise.resolve({ googleCalendarEventId: id, googleCalendarId: calendarId, googleSyncStatus: 'synced' });
  }
  return ensureAccessToken().then(function (tok) {
    const base = 'https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(calendarId) + '/events';
    const body = JSON.stringify(gBody);
    const headers = { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
    if (ev.googleCalendarEventId) {
      return httpsRequest('PATCH', base + '/' + encodeURIComponent(ev.googleCalendarEventId), headers, body);
    }
    return httpsRequest('POST', base, headers, body);
  }).then(function (r) {
    return { googleCalendarEventId: r.json.id, googleCalendarId: calendarId, googleSyncStatus: 'synced' };
  });
}

function friendlyError(err) {
  switch (err && err.code) {
    case 'not_connected': return 'Google Calendar is not connected.';
    case 'timeout': return 'Google request timed out.';
    case 'google': return 'Google rejected the request (status ' + (err.status || '?') + ').';
    default: return 'Google Calendar request failed.';
  }
}

module.exports = {
  SCOPES, getAuthUrl, exchangeCode, status, listCalendars, disconnect, syncEvent, friendlyError,
  _mock: mock,
};
