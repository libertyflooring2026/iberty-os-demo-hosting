'use strict';
/**
 * Signed licenses (Ed25519, Node built-in crypto). Headquarters signs; a retailer install verifies
 * OFFLINE with the public key it ships with. There is no phone-home, no remote kill switch and
 * no remote command channel: a perpetual license has no expiry and needs no server to stay valid.
 *
 * Token format:  base64url(JSON payload) + "." + base64url(signature over the payload bytes)
 * Payload: { v, licenseId, retailerId, instanceId, type: 'evaluation'|'perpetual', issuedAt,
 *            startsAt, expiresAt (null for perpetual), extensions: [...] }
 *
 * Because retailers receive editable source, evaluation enforcement cannot be tamper-proof; it is a
 * technical control paired with the signed evaluation agreement (spec §6).
 */
const crypto = require('crypto');

const EXPIRING_WINDOW_DAYS = 30;
const CLOCK_ROLLBACK_TOLERANCE_MS = 48 * 3600 * 1000;
const DAY = 86400000;

function b64u(buf) { return Buffer.from(buf).toString('base64url'); }

function generateKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

function sign(payload, privateKeyPem) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const sig = crypto.sign(null, body, crypto.createPrivateKey(privateKeyPem));
  return b64u(body) + '.' + b64u(sig);
}

/** Returns the payload when the signature is valid, else null. Never throws. */
function verify(token, publicKeyPem) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const body = Buffer.from(parts[0], 'base64url');
    const ok = crypto.verify(null, body, crypto.createPublicKey(publicKeyPem), Buffer.from(parts[1], 'base64url'));
    if (!ok) return null;
    return JSON.parse(body.toString('utf8'));
  } catch (e) { return null; }
}

/**
 * Local license status for one install.
 * clock: { highWaterMs } — the latest time this install has seen; protects against rolling the
 * computer clock back to stretch an evaluation (effective time = max(now, highWater)).
 */
function status(token, publicKeyPem, now, clock, expected) {
  now = now == null ? Date.now() : now;
  const p = verify(token, publicKeyPem);
  const bad = function (why) { return { state: 'invalid', readOnly: true, reason: why, message: 'License could not be verified (' + why + '). Records and exports remain available.' }; };
  if (!p) return bad('signature');
  // Identity and shape checks: a license signed for another retailer or install is not valid here.
  if (expected && expected.retailerId && p.retailerId !== expected.retailerId) return bad('retailer');
  if (expected && expected.instanceId && p.instanceId !== expected.instanceId) return bad('instance');
  if (p.type !== 'evaluation' && p.type !== 'perpetual') return bad('type');
  if (!isFinite(new Date(p.issuedAt).getTime()) || !isFinite(new Date(p.startsAt).getTime())) return bad('dates');
  if (p.type === 'perpetual' && p.expiresAt != null) return bad('dates');
  const hw = clock && clock.highWaterMs ? clock.highWaterMs : 0;
  const clockWarning = hw && now < hw - CLOCK_ROLLBACK_TOLERANCE_MS;
  const effective = Math.max(now, hw || 0);
  const base = { payload: p, clockWarning: !!clockWarning };
  if (p.type === 'perpetual') {
    return Object.assign(base, { state: 'permanent', readOnly: false, daysLeft: null, message: 'Perpetual license. Never expires and does not depend on a licensing server.' });
  }
  const exp = new Date(p.expiresAt).getTime();
  if (new Date(p.startsAt).getTime() > effective + DAY) return Object.assign(base, { state: 'invalid', readOnly: true, reason: 'not_started', message: 'Evaluation has not started yet.' });
  if (!isFinite(exp)) return Object.assign(base, { state: 'invalid', readOnly: true, message: 'Evaluation has no valid end date.' });
  const daysLeft = Math.ceil((exp - effective) / DAY);
  if (effective >= exp) {
    return Object.assign(base, { state: 'expired', readOnly: true, daysLeft: 0, message: 'Evaluation ended. The app is read-only: every record and export stays available. Nothing is deleted.' });
  }
  if (daysLeft <= EXPIRING_WINDOW_DAYS) {
    return Object.assign(base, { state: 'expiring', readOnly: false, daysLeft: daysLeft, message: 'Evaluation ends in ' + daysLeft + ' day' + (daysLeft === 1 ? '' : 's') + '.' });
  }
  return Object.assign(base, { state: 'active', readOnly: false, daysLeft: daysLeft, message: 'Evaluation active.' });
}

function evaluationPayload(o) {
  return {
    v: 1, licenseId: o.licenseId, retailerId: o.retailerId, instanceId: o.instanceId, type: 'evaluation',
    issuedAt: new Date(o.issuedAt).toISOString(), startsAt: new Date(o.startsAt).toISOString(),
    expiresAt: new Date(o.expiresAt).toISOString(), extensions: o.extensions || [],
  };
}

function perpetualPayload(o) {
  return {
    v: 1, licenseId: o.licenseId, retailerId: o.retailerId, instanceId: o.instanceId, type: 'perpetual',
    issuedAt: new Date(o.issuedAt).toISOString(), startsAt: new Date(o.issuedAt).toISOString(),
    expiresAt: null, convertedFrom: o.convertedFrom || null,
  };
}

module.exports = { generateKeys, sign, verify, status, evaluationPayload, perpetualPayload, EXPIRING_WINDOW_DAYS, DAY };
