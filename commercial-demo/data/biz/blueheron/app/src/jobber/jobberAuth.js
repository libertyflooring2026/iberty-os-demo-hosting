'use strict';
/**
 * Imported OAuth 2.0 (Authorization Code + PKCE).
 *   authorize: GET  https://api.getjobber.com/api/oauth/authorize
 *   token:     POST https://api.getjobber.com/api/oauth/token
 * Access tokens last 60 min; refresh tokens rotate. Secrets stay server-side;
 * tokens live on the persistent disk, never in the browser.
 */
const crypto = require('crypto');
const config = require('../config');
const store = require('./jobberStore');
const logger = require('../logger');

function b64url(buf) { return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function makeVerifier() { return b64url(crypto.randomBytes(48)); }          // 64-char URL-safe
function challengeFor(verifier) { return b64url(crypto.createHash('sha256').update(verifier).digest()); }

// Step 1: build the Imported authorization URL (and remember state + PKCE verifier).
function buildAuthorizeUrl() {
  if (!config.jobberConfigured) { const e = new Error('jobber_not_configured'); e.friendly = 'Imported Client ID/Secret are not set on the server.'; throw e; }
  const state = b64url(crypto.randomBytes(16));
  const verifier = makeVerifier();
  store.savePending({ state: state, verifier: verifier, createdAt: store.nowISO() });
  const p = new URLSearchParams({
    response_type: 'code',
    client_id: config.jobber.clientId,
    redirect_uri: config.jobber.redirectUri,
    state: state,
    code_challenge: challengeFor(verifier),
    code_challenge_method: 'S256',
  });
  return config.jobber.authBase + '/authorize?' + p.toString();
}

async function tokenRequest(params) {
  const ctrl = new AbortController();
  const to = setTimeout(function () { ctrl.abort(); }, config.jobber.timeoutMs);
  try {
    const res = await fetch(config.jobber.authBase + '/token', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'accept': 'application/json' },
      body: new URLSearchParams(params).toString(),
    });
    const j = await res.json().catch(function () { return {}; });
    if (!res.ok) { const e = new Error('jobber_token_http_' + res.status); e.status = res.status; e.friendly = (j && (j.error_description || j.error)) || ('HTTP ' + res.status); throw e; }
    return j;
  } finally { clearTimeout(to); }
}

function storeTokens(tok, prev) {
  const expiresInMs = (Number(tok.expires_in) || 3600) * 1000;
  const conn = Object.assign({}, prev || store.getConnection() || {}, {
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token || (prev && prev.refreshToken) || null, // keep old if not rotated
    tokenType: tok.token_type || 'Bearer',
    scope: tok.scope || (prev && prev.scope) || null,
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    connectedAt: (prev && prev.connectedAt) || store.nowISO(),
  });
  return store.saveConnection(conn);
}

// Step 2: exchange the authorization code for tokens.
async function handleCallback(code, state) {
  const pending = store.getPending();
  if (!pending || !pending.state || pending.state !== state) { const e = new Error('bad_state'); e.friendly = 'Authorization state did not match. Please start the connection again.'; throw e; }
  const tok = await tokenRequest({
    client_id: config.jobber.clientId,
    client_secret: config.jobber.clientSecret,
    grant_type: 'authorization_code',
    code: code,
    redirect_uri: config.jobber.redirectUri,
    code_verifier: pending.verifier,
  });
  store.clearPending();
  const conn = storeTokens(tok, null);
  logger.info('jobber connected', { expiresAt: conn.expiresAt });
  return conn;
}

async function refresh() {
  const conn = store.getConnection();
  if (!conn || !conn.refreshToken) { const e = new Error('no_refresh_token'); e.friendly = 'Not connected to Imported.'; throw e; }
  const tok = await tokenRequest({
    client_id: config.jobber.clientId,
    client_secret: config.jobber.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: conn.refreshToken,
  });
  logger.info('jobber token refreshed');
  return storeTokens(tok, conn);
}

// Return a valid access token, refreshing if it expires within 90s.
async function getAccessToken() {
  let conn = store.getConnection();
  if (!conn || !conn.accessToken) { const e = new Error('not_connected'); e.friendly = 'Not connected to Imported.'; e.notConnected = true; throw e; }
  const expMs = Date.parse(conn.expiresAt || 0);
  if (!expMs || expMs - Date.now() < 90 * 1000) { conn = await refresh(); }
  return conn.accessToken;
}

function status() {
  const conn = store.getConnection();
  if (!conn || !conn.accessToken) return { connected: false };
  return {
    connected: true,
    account: conn.account || null,
    connectedAt: conn.connectedAt || null,
    expiresAt: conn.expiresAt || null,
    scope: conn.scope || null,
    lastSuccessfulSyncAt: conn.lastSuccessfulSyncAt || null,
    lastAttemptedSyncAt: conn.lastAttemptedSyncAt || null,
  };
}

function disconnect() { store.clearConnection(); store.clearPending(); return { connected: false }; }

module.exports = {
  buildAuthorizeUrl: buildAuthorizeUrl, handleCallback: handleCallback,
  refresh: refresh, getAccessToken: getAccessToken, status: status, disconnect: disconnect,
  _makeVerifier: makeVerifier, _challengeFor: challengeFor,
};
