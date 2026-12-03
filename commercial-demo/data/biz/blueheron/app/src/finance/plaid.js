'use strict';
/**
 * Live bank and credit-card connections through Plaid (read-only): link a login once on Plaid's own hosted page,
 * then pull the account balances and each day's transactions automatically.
 *
 * Why the hosted page: Finance runs under a strict Content-Security-Policy (no outside scripts, no frames). Plaid's
 * hosted sign-in page needs neither, so the bank login happens on Plaid's page, never in Liberty OS, and the policy
 * stays as strict as before.
 *
 * What is stored: the connection's access token ENCRYPTED with FIN_DATA_KEY (never in clear text, never logged, never
 * in the audit log), the accounts under it, and the transactions as the bank reports them. Bank passwords never
 * reach Liberty OS. Nothing here can move money (read-only "transactions" access).
 *
 * Live transactions are kept apart from statement imports (table `transactions`): a bank feed is not statement
 * evidence, and mixing them could count the same purchase twice. They are shown in the "Live" view, labelled as such.
 *
 * Server settings (Render): PLAID_CLIENT_ID, PLAID_SECRET, and PLAID_ENV = sandbox | production (default production).
 * PLAID_BASE_URL overrides the address (used by the tests, which run against a stand-in Plaid).
 */
const db = require('./db');
const fincrypt = require('./fincrypt');
const audit = require('./audit');
const logger = require('../logger');

const LINK_MAX_MINUTES = 35;            // a hosted link session lasts 30 minutes
const SYNC_EVERY_MS = 6 * 60 * 60 * 1000;   // a connected account is refreshed at least this often
const SYNC_RETRY_MS = 15 * 60 * 1000;       // …and every 15 minutes while the first history is still being prepared
const TICK_MS = 5 * 60 * 1000;
const FIRST_DAYS = 730;                      // ask for up to two years of history when linking

function fail(code, message, status, extra) { const e = new Error(message || code); e.code = code; e.status = status || 400; e.friendly = message; if (extra) Object.assign(e, extra); return e; }

function config() {
  const env = String(process.env.PLAID_ENV || 'production').toLowerCase() === 'sandbox' ? 'sandbox' : 'production';
  const base = process.env.PLAID_BASE_URL || (env === 'sandbox' ? 'https://sandbox.plaid.com' : 'https://production.plaid.com');
  return { clientId: String(process.env.PLAID_CLIENT_ID || '').trim(), secret: String(process.env.PLAID_SECRET || '').trim(), env: env, base: base.replace(/\/+$/, '') };
}
function configured() { const c = config(); return !!(c.clientId && c.secret); }
function missing() { const c = config(), m = []; if (!c.clientId) m.push('PLAID_CLIENT_ID'); if (!c.secret) m.push('PLAID_SECRET'); return m; }

/** One call to Plaid. Plaid's errors become friendly messages; the access token and secret are never put in a message or a log. */
async function call(path, body) {
  const c = config();
  if (!configured()) throw fail('plaid_not_configured', 'Live bank connections are not set up on the server yet: add ' + missing().join(' and ') + ' in Render (Environment), then try again.', 503);
  const ctl = new AbortController(), timer = setTimeout(function () { ctl.abort(); }, 30000);
  let res, json = {};
  try {
    res = await fetch(c.base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ client_id: c.clientId, secret: c.secret }, body || {})), signal: ctl.signal });
    json = await res.json().catch(function () { return {}; });
  } catch (e) {
    throw fail('plaid_unreachable', 'Could not reach Plaid just now. Nothing was changed; try again in a minute.', 502);
  } finally { clearTimeout(timer); }
  if (!res.ok) {
    const code = json.error_code || ('http_' + res.status);
    const friendly = {
      ITEM_LOGIN_REQUIRED: 'The bank needs you to sign in again.',
      INVALID_API_KEYS: 'Plaid did not accept the PLAID_CLIENT_ID / PLAID_SECRET on the server. Check them in Render, and that PLAID_ENV matches the keys (sandbox keys only work with sandbox).',
      INVALID_CLIENT_ID: 'Plaid did not accept the PLAID_CLIENT_ID on the server. Check it in Render.',
      INVALID_SECRET: 'Plaid did not accept the PLAID_SECRET on the server. Check it in Render, and that PLAID_ENV matches the keys.',
      RATE_LIMIT_EXCEEDED: 'Plaid asked us to slow down. Try again in a few minutes.',
      PRODUCT_NOT_READY: 'The bank is still preparing the first transactions. It checks again by itself every few minutes.',
    }[code] || ('Plaid said: ' + String(json.error_message || json.display_message || ('error ' + res.status)).slice(0, 200));
    throw fail('plaid_' + String(code).toLowerCase(), friendly, res.status >= 500 ? 502 : 400, { plaid: code });
  }
  return json;
}

function cents(amount) { const n = Math.round(Number(amount || 0) * 100); return n === 0 ? 0 : -n; }          // Plaid: positive = money OUT. Blue Heron: money out is negative.
function centsPlain(v) { return v == null || v === '' || isNaN(Number(v)) ? null : Math.round(Number(v) * 100); }
function day(v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null; }

function mapType(a) {
  const t = String(a.type || '').toLowerCase(), s = String(a.subtype || '').toLowerCase();
  if (t === 'credit') return s === 'line of credit' ? 'line_of_credit' : 'credit_card';
  if (t === 'loan') return 'loan';
  if (t === 'depository') return s === 'savings' || s === 'money market' || s === 'cd' ? 'savings' : 'checking';
  return 'other';
}

// ---------------------------------------------------------------- reading what is stored
function pubConn(r) {
  return { id: r.id, institution: r.institution_name, status: r.status, statusDetail: r.status_detail, linkedAt: r.created_at, lastSyncAt: r.last_sync_at, lastSyncOkAt: r.last_sync_ok_at,
    lastSyncAdded: r.last_sync_added, historyReady: !!r.cursor };
}
function pubAcct(r) {
  return { id: r.id, connectionId: r.connection_id, name: r.name, officialName: r.official_name, mask: r.mask, type: r.type, subtype: r.subtype, accountId: r.account_id,
    liberty: r.account_id ? (db.one('SELECT name FROM accounts WHERE id = ?', [r.account_id]) || {}).name || null : null,
    currentCents: r.current_cents, availableCents: r.available_cents, limitCents: r.limit_cents, balanceAt: r.balance_at,
    liability: r.type === 'credit' || r.type === 'loan' };
}
function status() {
  const c = config();
  const conns = db.all("SELECT * FROM bank_connections WHERE status <> 'removed' ORDER BY created_at");
  return { configured: configured(), missing: missing(), env: c.env,
    connections: conns.map(function (r) { const o = pubConn(r); o.accounts = db.all('SELECT * FROM bank_accounts WHERE connection_id = ? ORDER BY name', [r.id]).map(pubAcct); return o; }) };
}

function listLive(f) {
  f = f || {};
  const where = ['t.removed_at IS NULL'], p = [];
  if (f.bankAccountId) { where.push('t.bank_account_id = ?'); p.push(String(f.bankAccountId)); }
  if (f.from && day(f.from)) { where.push('t.posted_date >= ?'); p.push(f.from); }
  if (f.to && day(f.to)) { where.push('t.posted_date <= ?'); p.push(f.to); }
  if (f.q) { where.push('(LOWER(COALESCE(t.description, \'\')) LIKE ? OR LOWER(COALESCE(t.merchant, \'\')) LIKE ?)'); const q = '%' + String(f.q).toLowerCase().replace(/[%_]/g, '') + '%'; p.push(q, q); }
  const limit = Math.max(1, Math.min(Number(f.limit) || 300, 1000));
  const rows = db.all('SELECT t.*, a.name AS acct_name, a.mask AS acct_mask, c.institution_name AS inst FROM live_transactions t JOIN bank_accounts a ON a.id = t.bank_account_id JOIN bank_connections c ON c.id = a.connection_id WHERE '
    + where.join(' AND ') + ' ORDER BY t.posted_date DESC, t.created_at DESC LIMIT ' + limit, p);
  return rows.map(function (t) {
    return { id: t.id, bankAccountId: t.bank_account_id, account: t.acct_name + (t.acct_mask ? ' ·' + t.acct_mask : ''), institution: t.inst, postedDate: t.posted_date, authorizedDate: t.authorized_date,
      description: t.description, merchant: t.merchant, category: t.category, amountCents: t.amount_cents, pending: !!t.pending };
  });
}

// ---------------------------------------------------------------- linking
/** Starts a "link a bank" session on Plaid's hosted page. The page opens the returned url in a new tab. */
async function startLink(actor, opts) {
  opts = opts || {};
  const body = { client_name: 'Blue Heron Flooring Group', language: 'en', country_codes: ['US'], user: { client_user_id: 'liberty-owner' }, hosted_link: { url_lifetime_seconds: LINK_MAX_MINUTES * 60 - 300 } };
  let conn = null;
  if (opts.connectionId) {   // sign in again to a bank that asked for it (Plaid "update mode")
    conn = db.one("SELECT * FROM bank_connections WHERE id = ? AND status <> 'removed'", [opts.connectionId]);
    if (!conn) throw fail('not_found', 'That bank connection was not found.', 404);
    body.access_token = fincrypt.openText(conn.access_token_enc, 'plaid:' + conn.id);
  } else { body.products = ['transactions']; body.transactions = { days_requested: FIRST_DAYS }; }
  const r = await call('/link/token/create', body);
  if (!r.link_token || !r.hosted_link_url) throw fail('plaid_no_link', 'Plaid did not give a sign-in page. Check that your Plaid account is approved, then try again.', 502);
  const id = db.id('lnk');
  db.run('INSERT INTO link_sessions (id, link_token_enc, status, created_at, created_by, result) VALUES (?, ?, ?, ?, ?, ?)',
    [id, fincrypt.sealText(r.link_token, 'plaidlink:' + id), 'waiting', db.nowISO(), String(actor || 'Marcus'), JSON.stringify({ mode: conn ? 'update' : 'new', connectionId: conn ? conn.id : null })]);
  audit.record(actor, conn ? 'bank_relink_started' : 'bank_link_started', 'link_session', id, { institution: conn ? conn.institution_name : null });
  return { linkId: id, url: r.hosted_link_url, minutes: LINK_MAX_MINUTES - 5 };
}

/** Asks Plaid whether the person finished the hosted page. When they did: stores the connection(s) and does the first pull. */
async function checkLink(actor, linkId) {
  const s = db.one('SELECT * FROM link_sessions WHERE id = ?', [String(linkId || '')]);
  if (!s) throw fail('not_found', 'That sign-in session was not found. Start again.', 404);
  const saved = s.result ? JSON.parse(s.result) : {};
  if (s.status !== 'waiting') return { status: s.status, connections: saved.connections || [] };
  const ageMin = (Date.now() - Date.parse(s.created_at)) / 60000;
  const token = fincrypt.openText(s.link_token_enc, 'plaidlink:' + s.id);
  const r = await call('/link/token/get', { link_token: token });
  const sessions = (r.link_sessions || []).filter(function (x) { return x && x.finished_at; });
  if (!sessions.length) {
    if (ageMin > LINK_MAX_MINUTES) { db.run("UPDATE link_sessions SET status = 'expired', finished_at = ? WHERE id = ?", [db.nowISO(), s.id]); return { status: 'expired', connections: [] }; }
    return { status: 'waiting', connections: [] };
  }
  const publics = [];
  sessions.forEach(function (x) { ((x.results && x.results.item_add_results) || []).forEach(function (i) { if (i && i.public_token) publics.push(i.public_token); }); if (!publics.length && x.on_success && x.on_success.public_token) publics.push(x.on_success.public_token); });
  const done = [];
  if (saved.mode === 'update' && saved.connectionId) {
    const c = db.one('SELECT * FROM bank_connections WHERE id = ?', [saved.connectionId]);
    if (c && sessions.some(function (x) { return x.on_success || (x.results && x.results.item_add_results); })) {
      db.run("UPDATE bank_connections SET status = 'active', status_detail = NULL WHERE id = ?", [c.id]);
      audit.record(actor, 'bank_relinked', 'bank_connection', c.id, { institution: c.institution_name });
      await syncConnection(c.id, { actor: actor }).catch(function () { /* the next scheduled pull tries again */ });
      done.push({ id: c.id, institution: c.institution_name });
    }
  } else {
    for (let i = 0; i < publics.length; i++) { done.push(await addConnection(actor, publics[i])); }
  }
  const status2 = done.length ? 'done' : 'exited';
  db.run('UPDATE link_sessions SET status = ?, finished_at = ?, result = ? WHERE id = ?', [status2, db.nowISO(), JSON.stringify({ mode: saved.mode, connectionId: saved.connectionId, connections: done }), s.id]);
  return { status: status2, connections: done };
}

/** Public token -> permanent (encrypted) access token, the accounts under it, and the first pull of transactions. */
async function addConnection(actor, publicToken) {
  const ex = await call('/item/public_token/exchange', { public_token: publicToken });
  if (!ex.access_token || !ex.item_id) throw fail('plaid_no_token', 'Plaid did not return the connection. Nothing was saved; try linking again.', 502);
  let instId = null, instName = 'Bank';
  try {
    const it = await call('/item/get', { access_token: ex.access_token });
    instId = it.item && it.item.institution_id || null;
    if (instId) { const inst = await call('/institutions/get_by_id', { institution_id: instId, country_codes: ['US'] }); instName = (inst.institution && inst.institution.name) || instName; }
  } catch (e) { /* the name is cosmetic */ }
  const ts = db.nowISO();
  let connId;
  const existing = db.one('SELECT * FROM bank_connections WHERE item_id = ?', [ex.item_id]);
  if (existing) {
    connId = existing.id;
    db.run("UPDATE bank_connections SET access_token_enc = ?, status = 'active', status_detail = NULL, removed_at = NULL WHERE id = ?", [fincrypt.sealText(ex.access_token, 'plaid:' + connId), connId]);
  } else {
    connId = db.id('bnk');
    db.run('INSERT INTO bank_connections (id, item_id, institution_id, institution_name, access_token_enc, status, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [connId, ex.item_id, instId, instName, fincrypt.sealText(ex.access_token, 'plaid:' + connId), 'active', ts, String(actor || 'Marcus')]);
  }
  audit.record(actor, 'bank_linked', 'bank_connection', connId, { institution: instName });
  const accts = await call('/accounts/get', { access_token: ex.access_token });
  upsertAccounts(actor, connId, instName, accts.accounts || []);
  await syncConnection(connId, { actor: actor }).catch(function (e) { logger.warn('finance first bank pull deferred', { code: e && e.code }); });
  return { id: connId, institution: instName };
}

function upsertAccounts(actor, connId, instName, list) {
  const accounts = require('./accounts');
  list.forEach(function (a) {
    if (!a || !a.account_id) return;
    const b = a.balances || {}, ts = db.nowISO();
    const have = db.one('SELECT * FROM bank_accounts WHERE connection_id = ? AND provider_account_id = ?', [connId, a.account_id]);
    const cur = centsPlain(b.current), avail = centsPlain(b.available), lim = centsPlain(b.limit);
    if (have) {
      db.run('UPDATE bank_accounts SET name = ?, official_name = ?, mask = ?, type = ?, subtype = ?, current_cents = ?, available_cents = ?, limit_cents = ?, balance_at = ? WHERE id = ?',
        [a.name || have.name, a.official_name || null, a.mask || null, a.type || null, a.subtype || null, cur, avail, lim, ts, have.id]);
      return;
    }
    const id = db.id('bac'), ltype = mapType(a), last4 = /^\d{4}$/.test(String(a.mask || '')) ? String(a.mask) : '';
    // The same account Marcus already set up for statements (same last 4 digits and kind)? Feed that one. Otherwise make a new one.
    let target = null;
    if (last4) {
      const taken = db.all('SELECT account_id FROM bank_accounts WHERE account_id IS NOT NULL').map(function (r) { return r.account_id; });
      target = db.all("SELECT * FROM accounts WHERE last4 = ? AND status = 'active'", [last4]).filter(function (x) { return taken.indexOf(x.id) < 0 && (x.type === ltype || (['checking', 'savings'].indexOf(x.type) >= 0 && ['checking', 'savings'].indexOf(ltype) >= 0)); })[0] || null;
    }
    let libId = target ? target.id : null;
    if (!libId) {
      const made = accounts.create(actor, { name: (a.official_name || a.name || 'Account'), institution: instName, type: ltype, last4: last4 });
      libId = made.id;
    }
    db.run('INSERT INTO bank_accounts (id, connection_id, provider_account_id, name, official_name, mask, type, subtype, account_id, current_cents, available_cents, limit_cents, balance_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, connId, a.account_id, a.name || 'Account', a.official_name || null, a.mask || null, a.type || null, a.subtype || null, libId, cur, avail, lim, ts, ts]);
    audit.record(actor, 'bank_account_linked', 'bank_account', id, { institution: instName, name: a.name, last4: last4, liberty: target ? 'existing' : 'created' });
  });
}

// ---------------------------------------------------------------- pulling transactions
const syncing = {};
/** Pulls everything new for one connection (balances, added / changed / removed transactions). Safe to run again and again. */
async function syncConnection(connId, opts) {
  opts = opts || {};
  if (syncing[connId]) return { skipped: true };
  syncing[connId] = true;
  try {
    const c = db.one("SELECT * FROM bank_connections WHERE id = ? AND status <> 'removed'", [connId]);
    if (!c) throw fail('not_found', 'That bank connection was not found.', 404);
    const token = fincrypt.openText(c.access_token_enc, 'plaid:' + c.id);
    const startCursor = c.cursor || '';
    let cursor = startCursor, added = [], modified = [], removed = [], accts = null, tries = 0;
    for (;;) {
      let r;
      try { r = await call('/transactions/sync', { access_token: token, cursor: cursor || undefined, count: 500, options: { include_personal_finance_category: true } }); }
      catch (e) {
        if (e.plaid === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' && tries < 3) { tries++; cursor = startCursor; added = []; modified = []; removed = []; continue; }   // the bank changed mid-way: start this pull over
        if (e.plaid === 'ITEM_LOGIN_REQUIRED' || e.plaid === 'PENDING_EXPIRATION') {
          db.run("UPDATE bank_connections SET status = 'needs_relogin', status_detail = ?, last_sync_at = ? WHERE id = ?", [e.friendly, db.nowISO(), c.id]);
          audit.record(opts.actor || 'system', 'bank_needs_relogin', 'bank_connection', c.id, { institution: c.institution_name });
        } else {
          db.run('UPDATE bank_connections SET status_detail = ?, last_sync_at = ? WHERE id = ?', [String(e.friendly || e.message).slice(0, 200), db.nowISO(), c.id]);
        }
        throw e;
      }
      added = added.concat(r.added || []); modified = modified.concat(r.modified || []); removed = removed.concat(r.removed || []);
      if (r.accounts) accts = r.accounts;
      cursor = r.next_cursor || cursor;
      if (!r.has_more) break;
    }
    const ts = db.nowISO();
    let nAdded = 0;
    db.tx(function () {
      if (accts) upsertAccounts(opts.actor || 'system', c.id, c.institution_name, accts);
      const byProv = {};
      db.all('SELECT id, provider_account_id FROM bank_accounts WHERE connection_id = ?', [c.id]).forEach(function (a) { byProv[a.provider_account_id] = a.id; });
      const put = function (t) {
        const ba = byProv[t.account_id]; if (!ba) return false;
        const date = day(t.date); if (!date) return false;
        const have = db.one('SELECT id FROM live_transactions WHERE provider_txn_id = ?', [t.transaction_id]);
        const cat = t.personal_finance_category && t.personal_finance_category.primary ? String(t.personal_finance_category.primary).slice(0, 60) : null;
        const vals = [ba, t.pending_transaction_id || null, date, day(t.authorized_date), String(t.name || t.merchant_name || '').slice(0, 200), t.merchant_name ? String(t.merchant_name).slice(0, 120) : null, cat, cents(t.amount), t.pending ? 1 : 0, ts];
        if (have) { db.run('UPDATE live_transactions SET bank_account_id = ?, pending_txn_id = ?, posted_date = ?, authorized_date = ?, description = ?, merchant = ?, category = ?, amount_cents = ?, pending = ?, removed_at = NULL, updated_at = ? WHERE id = ?', vals.concat([have.id])); return false; }
        db.run('INSERT INTO live_transactions (id, bank_account_id, pending_txn_id, posted_date, authorized_date, description, merchant, category, amount_cents, pending, created_at, updated_at, provider_txn_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [db.id('ltx')].concat(vals.slice(0, 9), [ts, ts, t.transaction_id]));
        return true;
      };
      added.forEach(function (t) { if (put(t)) nAdded++; });
      modified.forEach(function (t) { put(t); });
      removed.forEach(function (t) { if (t && t.transaction_id) db.run('UPDATE live_transactions SET removed_at = ?, updated_at = ? WHERE provider_txn_id = ? AND removed_at IS NULL', [ts, ts, t.transaction_id]); });
      db.run("UPDATE bank_connections SET cursor = ?, status = 'active', status_detail = NULL, last_sync_at = ?, last_sync_ok_at = ?, last_sync_added = ? WHERE id = ?", [cursor || null, ts, ts, nAdded, c.id]);
    });
    return { added: nAdded, changed: modified.length, removed: removed.length, historyReady: !!cursor };
  } finally { delete syncing[connId]; }
}

async function syncAll(actor) {
  const out = [];
  const list = db.all("SELECT id, institution_name FROM bank_connections WHERE status IN ('active','error')");
  for (let i = 0; i < list.length; i++) {
    try { const r = await syncConnection(list[i].id, { actor: actor }); out.push(Object.assign({ institution: list[i].institution_name }, r)); }
    catch (e) { out.push({ institution: list[i].institution_name, error: e.friendly || e.message }); }
  }
  return out;
}

// ---------------------------------------------------------------- housekeeping
async function removeConnection(actor, id) {
  const c = db.one("SELECT * FROM bank_connections WHERE id = ? AND status <> 'removed'", [id]);
  if (!c) throw fail('not_found', 'That bank connection was not found.', 404);
  try { await call('/item/remove', { access_token: fincrypt.openText(c.access_token_enc, 'plaid:' + c.id) }); }
  catch (e) { if (e.code === 'plaid_unreachable' || e.code === 'plaid_not_configured') throw e; /* Plaid already forgot it: still disconnect here */ }
  db.run("UPDATE bank_connections SET status = 'removed', removed_at = ?, access_token_enc = 'removed', cursor = NULL WHERE id = ?", [db.nowISO(), c.id]);
  audit.record(actor, 'bank_unlinked', 'bank_connection', c.id, { institution: c.institution_name });
  return { ok: true };
}

/** Which Blue Heron account a linked account feeds (the one statements for it are uploaded to). accountId null = make a new one. */
function mapAccount(actor, bankAccountId, accountId) {
  const a = db.one('SELECT * FROM bank_accounts WHERE id = ?', [bankAccountId]);
  if (!a) throw fail('not_found', 'That linked account was not found.', 404);
  let target = accountId ? db.one('SELECT * FROM accounts WHERE id = ?', [accountId]) : null;
  if (accountId && !target) throw fail('not_found', 'That account was not found.', 404);
  if (!target) {
    const conn = db.one('SELECT institution_name FROM bank_connections WHERE id = ?', [a.connection_id]) || {};
    target = require('./accounts').create(actor, { name: a.official_name || a.name, institution: conn.institution_name || '', type: mapType(a), last4: /^\d{4}$/.test(String(a.mask || '')) ? a.mask : '' });
  }
  db.run('UPDATE bank_accounts SET account_id = ? WHERE id = ?', [target.id, a.id]);
  audit.record(actor, 'bank_account_mapped', 'bank_account', a.id, { to: target.name });
  return { ok: true, accountId: target.id };
}

let timer = null;
function dueNow(c) {
  if (c.status !== 'active' && c.status !== 'error') return false;
  if (!c.last_sync_at) return true;
  return Date.now() - Date.parse(c.last_sync_at) > (c.cursor ? SYNC_EVERY_MS : SYNC_RETRY_MS);
}
/** Refreshes linked accounts on its own (every few hours; every 15 minutes until the first history is ready). Quiet when nothing is linked. */
function startScheduler() {
  if (timer) return;
  timer = setInterval(function () {
    if (!configured()) return;
    let due = [];
    try { due = db.all("SELECT * FROM bank_connections WHERE status IN ('active','error')").filter(dueNow); } catch (e) { return; }
    due.reduce(function (p, c) { return p.then(function () { return syncConnection(c.id, { actor: 'system' }).catch(function (e) { logger.warn('finance bank pull failed', { code: e && e.code }); }); }); }, Promise.resolve());
  }, TICK_MS);
  if (timer.unref) timer.unref();
}
function stopScheduler() { if (timer) clearInterval(timer); timer = null; }

module.exports = { config: config, configured: configured, status: status, listLive: listLive, startLink: startLink, checkLink: checkLink, syncConnection: syncConnection, syncAll: syncAll,
  removeConnection: removeConnection, mapAccount: mapAccount, startScheduler: startScheduler, stopScheduler: stopScheduler, _cents: cents };
