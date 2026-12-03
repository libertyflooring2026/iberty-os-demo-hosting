'use strict';
/**
 * Statement import: original document → extraction (background job) → PREVIEW (review, corrections,
 * duplicate decisions) → APPROVE (one transaction: immutable source records + normalized transactions) —
 * or reject, or later reverse.
 *
 * Guarantees:
 *  - Re-uploading the same file never creates a second import (documents are unique by SHA-256).
 *  - Approving is idempotent: a second approval of the same batch changes nothing.
 *  - Overlapping sources do not double-count: rows recognised as an existing transaction are recorded
 *    as additional EVIDENCE for it (transaction_sources), not as a new transaction (see dedupe.js).
 *  - Each import is checked against its own statement balances (opening + activity = closing). A
 *    difference is shown in dollars and blocks approval unless Marcus approves it with a written reason.
 *  - Every correction keeps the value as extracted (original_json) and is written to the audit log with
 *    before/after values.
 */
const db = require('./db');
const money = require('./money');
const dates = require('./parsers/dates');
const audit = require('./audit');
const docStore = require('./docStore');
const dedupe = require('./dedupe');
const jobs = require('./jobs');
const accounts = require('./accounts');
const textSources = require('./textSources');
const fincrypt = require('./fincrypt');

function fail(code, message, status, extra) { const e = new Error(message || code); e.code = code; e.status = status || 400; e.friendly = message; if (extra) e.details = extra; return e; }
const STATEMENT_KINDS = ['statement', 'loan_statement'];
const OPEN_STATES = ['queued', 'extracting', 'needs_ocr', 'preview', 'failed', 'rejected'];

// ---------------------------------------------------------------- extraction

/** Queue reading of a newly stored document (statements only; receipts/invoices are read in Phase 3). */
function queueForDocument(docId, payload) {
  const d = db.one('SELECT * FROM documents WHERE id = ?', [docId]);
  if (!d || STATEMENT_KINDS.indexOf(d.kind) < 0) return null;
  if (db.one("SELECT 1 AS x FROM import_batches WHERE document_id = ? AND status = 'approved' LIMIT 1", [docId])) throw fail('already_approved', 'This document already has an approved import. Reverse it first to read it again.', 409);
  db.run("UPDATE documents SET status = 'queued', status_detail = NULL WHERE id = ?", [docId]);
  const id = jobs.enqueue('extract', docId, payload || null);
  jobs.kick();
  return id;
}

async function readParts(doc, buf, payload, progress) {
  payload = payload || {};
  const acctType = (payload.accountId && (accounts.get(payload.accountId) || {}).type) || (doc.account_id && (accounts.get(doc.account_id) || {}).type) || null;
  if (doc.detected_format === 'csv') { progress('Reading CSV'); return require('./parsers/csv').extract(buf, { mapping: payload.mapping, signMode: payload.signMode, accountType: acctType }).parts; }
  if (doc.detected_format === 'ofx') { progress('Reading OFX/QFX'); return require('./parsers/ofx').extract(buf).parts; }
  const pdfReader = require('./parsers/pdfStatement');
  let src = null;
  if (doc.detected_format === 'pdf' && !payload.forceOcr && !payload.useAi) {
    progress('Reading PDF text');
    src = await textSources.pdfPages(buf);
    if (src.error) return [{ method: 'pdf_text', rows: [], warnings: [src.error], failed: true }];
    const withText = src.pages.filter(function (p) { return textSources.nonSpace(p) >= 30; }).length;
    if (withText > 0 && withText >= Math.ceil(src.pages.length / 2)) return [pdfReader.extract(src.pages, { accountType: acctType, method: src.method, methodDetail: src.methodDetail })];
  }
  // Scanned PDF or a photo: OCR on the server if available, otherwise AI reading if Marcus turned it on.
  if (!payload.useAi && textSources.ocrAvailable() && doc.detected_format !== 'heic') {
    if (!src && doc.detected_format === 'pdf') { try { src = await textSources.pdfPages(buf); } catch (e) { src = null; } }   // to know the real page count
    progress('Running OCR (this can take a minute per page)');
    let o = null;
    try { o = await textSources.ocr(buf, doc.detected_format); }
    catch (e) { return [{ method: 'ocr', rows: [], failed: true, pagesTotal: src && src.pages ? src.pages.length : null, warnings: ['This file could not be read, even by OCR (' + String(e.message || 'error').replace(/[^\w .:-]/g, '').slice(0, 60) + '). It may be damaged or password-protected. Download it again from the bank, or upload the CSV/OFX for the same period.'] }]; }
    if (o) {
      const p = pdfReader.extract(o.pages, { accountType: acctType, ocr: o, method: o.method, methodDetail: o.methodDetail });
      p.warnings.unshift('Read by OCR — compare every row with the original before approving.');
      const total = src && src.pages ? src.pages.length : o.pages.length;
      if (total > o.pages.length) { p.pagesTotal = total; p.warnings.push('Only the first ' + o.pages.length + ' of ' + total + ' pages were read by OCR (limit ' + textSources.LIMITS.ocrPages + ').'); }
      return [p];
    }
  }
  if (doc.detected_format === 'heic') return [{ method: 'needs_ocr', rows: [], needsOcr: true, warnings: ['iPhone HEIC photos cannot be read yet. In the Photos app, share the photo as JPEG (or set Camera → Formats → Most Compatible) and upload that.'] }];
  if (textSources.aiEnabled() && textSources.aiConfigured()) {
    progress('AI reading');
    const a = await textSources.aiTranscribe(buf, doc.detected_format);
    const p = pdfReader.extract(a.pages, { accountType: acctType, ocr: a, method: a.method, methodDetail: a.methodDetail });
    p.warnings.unshift('Transcribed by AI reading — every value must be checked against the original before approving.');
    p.rows.forEach(function (r) { if (r.confidence === 'high') r.confidence = 'medium'; });
    return [p];
  }
  return [{ method: 'needs_ocr', rows: [], needsOcr: true, pagesTotal: src ? src.pages.length : null, pagesWithText: src ? src.pages.filter(function (p) { return textSources.nonSpace(p) >= 30; }).length : null,
    warnings: ['This document has no readable text (scanned or photographed). OCR is not installed on this server and AI reading is off. Turn on AI reading in Finance → Settings, or upload the bank’s CSV/OFX export for this period.'] }];
}

function norm(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, ''); }

/**
 * Account identity from what the FILE says. Returns { kind, fingerprint, scope, label } or null.
 *  ofx              — institution id (FID / bank routing id) + FULL account id: a strong identifier.
 *  statement_label  — the statement's printed bank name + last 4 + type: weak (two accounts can share it).
 * The full account id is used only here, inside a keyed fingerprint; it is never stored.
 */
function fileIdentity(hint) {
  hint = hint || {};
  if (hint.fullId) {
    const fp = fincrypt.fingerprint('account', 'ofx|' + norm(hint.institutionId) + '|' + norm(hint.fullId));
    return { kind: 'ofx', fingerprint: fp, scope: 'ofx:' + fp.slice(0, 40), label: (hint.institution || 'Bank download') + ' · account ending ' + (hint.last4 || '?') };
  }
  if (hint.last4) {
    const fp = fincrypt.fingerprint('account', 'statement|' + norm(hint.institution) + '|' + hint.last4 + '|' + (hint.type || ''));
    return { kind: 'statement_label', fingerprint: fp, scope: null, label: (hint.institution || 'Statement') + ' · ending ' + hint.last4 };
  }
  return null;
}

/**
 * Which Blue Heron account is this file for? Never decided by the last 4 digits alone: they must also match the bank and the kind of account, and point to exactly one account.
 *  - Marcus's choice at upload counts as confirmed, unless the file contradicts it (different last 4, type,
 *    currency, or an identifier Marcus already mapped to another account) — then it needs his confirmation.
 *  - Otherwise only an identifier Marcus confirmed before (on an earlier approval) assigns the account
 *    automatically, and only when it points to exactly ONE active account.
 *  - Anything else: no account; accounts that share the last 4 / type are offered as suggestions.
 */
function resolveAccount(d, hint, identity, chosenId) {
  hint = hint || {};
  const acct = function (id) { return d.prepare('SELECT * FROM accounts WHERE id = ?').get(id); };
  const mapped = identity ? d.prepare("SELECT DISTINCT m.account_id FROM account_identifiers m JOIN accounts a ON a.id = m.account_id WHERE m.kind = ? AND m.fingerprint = ? AND a.status = 'active'").all(identity.kind, identity.fingerprint).map(function (x) { return x.account_id; }) : [];
  const conflicts = function (a) {
    const out = [];
    if (hint.last4 && a.last4 && hint.last4 !== a.last4) out.push('the file says the account ends in ' + hint.last4 + ', but ' + a.name + ' ends in ' + a.last4);
    if (hint.type && accounts.isLiability(hint.type) !== accounts.isLiability(a.type)) out.push('the file looks like a ' + (accounts.isLiability(hint.type) ? 'credit card / credit account' : 'bank account') + ', but ' + a.name + ' is a ' + a.type.replace('_', ' '));
    if (hint.currency && a.currency && hint.currency.toUpperCase() !== a.currency) out.push('the file is in ' + hint.currency + ', the account in ' + a.currency);
    if (mapped.length && mapped.indexOf(a.id) < 0) out.push('this file’s account identifier was confirmed earlier for a different account');
    return out;
  };
  if (chosenId) {
    const a = acct(chosenId);
    if (a) {
      const c = conflicts(a);
      return c.length ? { accountId: a.id, confirmed: 0, basis: 'You chose ' + a.name + ' at upload, but ' + c.join('; ') + '. Confirm or choose another account.' }
        : { accountId: a.id, confirmed: 1, basis: 'You chose this account at upload.' };
    }
  }
  if (mapped.length === 1) {
    const a = acct(mapped[0]); const c = conflicts(a).filter(function (x) { return !/confirmed earlier/.test(x); });
    if (identity.kind === 'ofx' && !c.length) return { accountId: a.id, confirmed: 1, basis: 'Matched by the bank’s account identifier, which you confirmed for this account before.' };
    // A weak identifier (statement label) only SUGGESTS, even when confirmed before: two accounts can share it.
    return { accountId: null, confirmed: 0, basis: 'Suggested: ' + a.name + ' (you used it for statements labelled like this before). Confirm it.', candidates: [a.id] };
  }
  if (mapped.length > 1) return { accountId: null, confirmed: 0, basis: 'This file’s identifier was confirmed for ' + mapped.length + ' different accounts. Choose the right one.', candidates: mapped };
  const cands = d.prepare("SELECT * FROM accounts WHERE status = 'active'").all().filter(function (a) {
    if (hint.last4 && a.last4 !== hint.last4) return false;
    if (hint.type && accounts.isLiability(hint.type) !== accounts.isLiability(a.type)) return false;
    return !!hint.last4;
  }).map(function (a) { return a.id; });
  // Exactly one active account ends in these four digits, is the same kind of account, and belongs to the same bank: assign it, and say how.
  if (hint.last4 && norm(hint.institution)) {
    const hi = norm(hint.institution);
    const same = cands.map(acct).filter(function (a) { const ai = norm(a.institution); return ai && (hi.indexOf(ai) >= 0 || ai.indexOf(hi) >= 0) && !conflicts(a).length; });
    if (same.length === 1) return { accountId: same[0].id, confirmed: 1, basis: 'Matched automatically: the file says the account ends in ' + hint.last4 + ' and ' + same[0].name + ' is the only ' + same[0].institution + ' account ending in ' + hint.last4 + '.', candidates: cands };
  }
  return { accountId: null, confirmed: 0, basis: cands.length ? 'Suggested by last 4 digits only — confirm which account this is.' : 'Choose which account this file is for.', candidates: cands };
}

/** Job handler: read the document and (re)build its preview batches. Safe to run again. */
async function extractJob(docId, payload, progress) {
  payload = payload || {};
  progress = progress || function () {};
  db.run("UPDATE documents SET status = 'extracting' WHERE id = ?", [docId]);
  const r = docStore.read(docId);
  const parts = await readParts(r.doc, r.buffer, payload, progress);
  progress('Saving preview');
  db.tx(function (d) {
    if (d.prepare("SELECT 1 AS x FROM import_batches WHERE document_id = ? AND status = 'approved' LIMIT 1").get(docId)) throw Object.assign(fail('already_approved', 'Already approved.'), { permanent: true });
    d.prepare("DELETE FROM import_batches WHERE document_id = ? AND status IN ('" + OPEN_STATES.join("','") + "')").run(docId);
    const maxPart = d.prepare('SELECT MAX(part) AS m FROM import_batches WHERE document_id = ?').get(docId);
    let next = maxPart && maxPart.m != null ? maxPart.m + 1 : 0;
    const ts = db.nowISO();
    parts.forEach(function (p, i) {
      const id = db.id('imp');
      const identity = fileIdentity(p.accountHint);
      const chosen = payload.accountId || (parts.length === 1 && r.doc.account_id) || null;
      const res = resolveAccount(d, p.accountHint, identity, chosen);
      const status = p.failed ? 'failed' : p.needsOcr ? 'needs_ocr' : 'preview';
      // The stored hint never contains the full account id or institution id (used above only for the fingerprint).
      const hint = Object.assign({}, p.accountHint || {}, { statementSummary: p.statementSummary || null, liability: !!p.liability, periodSource: p.periodSource || null, candidates: res.candidates || [], identityLabel: identity ? identity.label : null, identityKind: identity ? identity.kind : null });
      delete hint.fullId; delete hint.institutionId;
      d.prepare('INSERT INTO import_batches (id, document_id, part, account_id, status, method, method_detail, period_start, period_end, opening_cents, closing_cents, balance_source, sign_mode, csv_mapping, account_hint, pages_total, pages_with_text, warnings, created_at, updated_at, account_basis, account_confirmed, account_fingerprint, account_fp_kind, external_scope, pages_expected) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, docId, next++, res.accountId, status, p.method || null, p.methodDetail || null, p.periodStart || null, p.periodEnd || null, p.openingCents == null ? null : p.openingCents, p.closingCents == null ? null : p.closingCents,
          p.balanceSource || null, p.signMode || 'as_is', p.csvMapping ? JSON.stringify(p.csvMapping) : null, JSON.stringify(hint),
          p.pagesTotal == null ? null : p.pagesTotal, p.pagesWithText == null ? null : p.pagesWithText, JSON.stringify(p.warnings || []), ts, ts,
          res.basis, res.confirmed, identity ? identity.fingerprint : null, identity ? identity.kind : null, identity && identity.scope ? identity.scope : null, p.pagesExpected == null ? null : p.pagesExpected);
      const ins = d.prepare('INSERT INTO staged_rows (id, batch_id, line_no, page, posted_date, description, amount_cents, running_balance_cents, external_id, txn_type, pending, confidence, raw_text, issues) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      const used = new Set();
      (p.rows || []).forEach(function (row, k) {
        let ln = row.lineNo || k + 1; while (used.has(ln)) ln += 100000; used.add(ln);
        ins.run(db.id('srow'), id, ln, row.page == null ? null : row.page, row.postedDate || null, row.description || '', row.amountCents == null ? null : row.amountCents,
          row.runningBalanceCents == null ? null : row.runningBalanceCents, row.externalId || null, row.txnType || null, row.pending ? 1 : 0, row.confidence || null, row.rawText || null, JSON.stringify(row.issues || []));
      });
      recompute(d, id);
      dedupe.evaluateBatch(d, id);
    });
    const anyReview = parts.some(function (p) { return !p.failed; });
    d.prepare('UPDATE documents SET status = ?, status_detail = ? WHERE id = ?').run(anyReview ? 'needs_review' : 'failed', parts.length + ' part(s) read', docId);
    audit.record('system', 'document_extracted', 'document', docId, { parts: parts.length, rows: parts.reduce(function (s, p) { return s + (p.rows || []).length; }, 0), method: parts.map(function (p) { return p.method; }).join(',') });
  });
}
jobs.register('extract', extractJob);
jobs.register('extract:failed', function (docId, e) {
  try { db.run("UPDATE documents SET status = 'failed', status_detail = ? WHERE id = ?", [String(e.friendly || 'Reading failed. Try again, or upload a CSV/OFX export instead.').slice(0, 200), docId]); } catch (x) { /* ignore */ }
});

// ---------------------------------------------------------------- checks

function isLiabilityBatch(d, b) {
  if (b.account_id) { const a = d.prepare('SELECT type FROM accounts WHERE id = ?').get(b.account_id); if (a) return accounts.isLiability(a.type); }
  try { return !!JSON.parse(b.account_hint || '{}').liability; } catch (e) { return false; }
}

/** Recalculate a batch's totals and its balance check. */
function recompute(d, batchId) {
  const b = d.prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId);
  const rows = d.prepare('SELECT amount_cents, excluded, pending, dup_status, dup_decision, dup_target_id, txn_type FROM staged_rows WHERE batch_id = ?').all(batchId);
  // A loan's interest payment is cash paid but does not change the principal owed, so it is left out of the balance check.
  const counted = rows.filter(function (r) { return !r.excluded && !r.pending && r.amount_cents != null && r.txn_type !== 'loan_interest'; });
  const s = money.sum(counted.map(function (r) { return r.amount_cents; }));
  let computed = null, diff = null, conf = 'unverified';
  if (b.opening_cents != null && b.closing_cents != null) {
    computed = isLiabilityBatch(d, b) ? b.opening_cents - s : b.opening_cents + s;
    money.assertCents(computed);
    diff = b.closing_cents - computed;
    conf = diff === 0 ? 'balanced' : 'unbalanced';
  }
  d.prepare('UPDATE import_batches SET row_count = ?, sum_cents = ?, computed_closing_cents = ?, difference_cents = ?, confidence = ?, updated_at = ? WHERE id = ?')
    .run(rows.length, s, computed, diff, conf, db.nowISO(), batchId);
}

// ---------------------------------------------------------------- reading batches

function pubBatch(b) {
  if (!b) return null;
  let hint = {}; try { hint = JSON.parse(b.account_hint || '{}'); } catch (e) { hint = {}; }
  return { id: b.id, documentId: b.document_id, part: b.part, accountId: b.account_id, status: b.status, method: b.method, methodDetail: b.method_detail,
    periodStart: b.period_start, periodEnd: b.period_end, periodSource: hint.periodSource || null, openingCents: b.opening_cents, closingCents: b.closing_cents, balanceSource: b.balance_source,
    signMode: b.sign_mode, csvMapping: b.csv_mapping ? JSON.parse(b.csv_mapping) : null, accountHint: hint, pagesTotal: b.pages_total, pagesWithText: b.pages_with_text,
    rowCount: b.row_count, sumCents: b.sum_cents, computedClosingCents: b.computed_closing_cents, differenceCents: b.difference_cents, check: b.confidence,
    warnings: b.warnings ? JSON.parse(b.warnings) : [], accountBasis: b.account_basis, accountConfirmed: !!b.account_confirmed, accountCandidates: hint.candidates || [], identityLabel: hint.identityLabel || null,
    pagesExpected: b.pages_expected, reviewAck: b.review_ack ? JSON.parse(b.review_ack) : null, needsRowCheck: rowCheckAll(b), createdAt: b.created_at, updatedAt: b.updated_at, approvedAt: b.approved_at, approvedBy: b.approved_by, version: b.version };
}
function pubRow(r) {
  return { id: r.id, lineNo: r.line_no, page: r.page, postedDate: r.posted_date, description: r.description, amountCents: r.amount_cents, runningBalanceCents: r.running_balance_cents,
    externalId: r.external_id, txnType: r.txn_type, pending: !!r.pending, confidence: r.confidence, rawText: r.raw_text, issues: r.issues ? JSON.parse(r.issues) : [],
    edited: !!r.edited, checked: !!r.checked, original: r.original_json ? JSON.parse(r.original_json) : null, excluded: !!r.excluded,
    duplicate: { status: r.dup_status, targetId: r.dup_target_id, evidence: r.dup_evidence, decision: r.dup_decision } };
}

/** OCR and AI-read imports need EVERY row checked against the original; others only their low-confidence rows. */
function rowCheckAll(b) { return b.method === 'ocr' || b.method === 'ai_reading'; }
function needsCheck(b, r) { return !r.edited && !r.checked && (rowCheckAll(b) || r.confidence === 'low'); }
function pagesProblem(b) {
  if (b.pages_total != null && b.pages_with_text != null && b.pages_with_text < b.pages_total) return (b.pages_total - b.pages_with_text) + ' page(s) had no readable text';
  if (b.pages_expected != null && b.pages_total != null && b.pages_expected > b.pages_total) return 'the statement has ' + b.pages_expected + ' pages but the file has ' + b.pages_total;
  return null;
}

function blockers(d, b) {
  const out = [];
  if (b.status !== 'preview') out.push('This import is ' + b.status + '.');
  if (!b.account_id) out.push(b.account_basis || 'Choose which account this statement is for.');
  else if (!b.account_confirmed) out.push(b.account_basis || 'Confirm which account this is.');
  const rows = d.prepare('SELECT * FROM staged_rows WHERE batch_id = ?').all(b.id);
  const inc = rows.filter(function (r) { return !r.excluded && !r.pending; });
  const missing = inc.filter(function (r) { return r.amount_cents == null || !r.posted_date; }).length;
  if (missing) out.push(missing + ' row(s) are missing a date or amount — fix or exclude them.');
  const unknownSign = inc.filter(function (r) { return JSON.parse(r.issues || '[]').indexOf('sign_unknown') >= 0 && !r.edited && !r.checked; }).length;
  if (unknownSign) out.push(unknownSign + ' row(s) have an unknown money-in/out direction — confirm each one.');
  const unchecked = inc.filter(function (r) { return needsCheck(b, r); }).length;
  if (unchecked) out.push(unchecked + ' row(s) must be checked against the original ' + (rowCheckAll(b) ? '(every row of an OCR / AI-read import)' : '(low confidence)') + '.');
  const undecided = inc.filter(function (r) { return r.dup_status === 'possible' && !r.dup_decision; }).length;
  if (undecided) out.push(undecided + ' possible duplicate(s) need a decision (same transaction, or different).');
  if (!inc.length) {
    // A month with no activity is real: balances that agree (beginning = ending) can be approved once the period is known.
    if (b.opening_cents != null && b.closing_cents != null && b.opening_cents === b.closing_cents) { if (!b.period_start || !b.period_end) out.push('This statement shows no activity. Enter the statement period (start and end dates) to approve it.'); }
    else out.push('There are no rows to import.');
  }
  return out;
}

/** The bank's printed "N deposits / N withdrawals totaling $X" against the rows currently counted, or null when the statement printed none. */
function summaryCheck(b, rows) {
  let hint = {}; try { hint = JSON.parse(b.account_hint || '{}'); } catch (e) { hint = {}; }
  const sm = hint.statementSummary; if (!sm || hint.liability) return null;
  const got = { deposits: { n: 0, cents: 0 }, withdrawals: { n: 0, cents: 0 } };
  rows.forEach(function (r) { if (r.excluded || r.pending || r.amountCents == null) return; const k = r.amountCents >= 0 ? 'deposits' : 'withdrawals'; got[k].n++; got[k].cents += Math.abs(r.amountCents); });
  const items = [];
  ['deposits', 'withdrawals'].forEach(function (k) { if (sm[k]) items.push({ kind: k, statementCount: sm[k].n, statementCents: sm[k].cents, readCount: got[k].n, readCents: got[k].cents, match: sm[k].n === got[k].n && sm[k].cents === got[k].cents }); });
  return items.length ? { items: items, allMatch: items.every(function (i) { return i.match; }) } : null;
}

function getBatch(id) {
  const d = db.get();
  const b = d.prepare('SELECT * FROM import_batches WHERE id = ?').get(id);
  if (!b) throw fail('not_found', 'Import not found.', 404);
  const rows = d.prepare('SELECT * FROM staged_rows WHERE batch_id = ? ORDER BY line_no').all(id).map(pubRow);
  const doc = docStore.pub(d.prepare('SELECT * FROM documents WHERE id = ?').get(b.document_id));
  const counts = { total: rows.length, excluded: 0, pending: 0, duplicate: 0, possible: 0, new: 0, lowConfidence: 0, edited: 0 };
  rows.forEach(function (r) { if (r.excluded) counts.excluded++; else if (r.pending) counts.pending++; else counts[r.duplicate.status]++; if (r.confidence === 'low') counts.lowConfidence++; if (r.edited) counts.edited++; });
  return { batch: pubBatch(b), document: doc, rows: rows, counts: counts, summaryCheck: summaryCheck(b, rows), blockers: blockers(d, b), jobs: jobs.forRef(b.document_id), liability: isLiabilityBatch(d, b) };
}

function listBatches(filter) {
  filter = filter || {};
  const where = [], p = [];
  if (filter.status) { where.push('b.status = ?'); p.push(filter.status); }
  if (filter.review) where.push("b.status IN ('preview','needs_ocr','failed','queued','extracting')");
  if (filter.accountId) { where.push('b.account_id = ?'); p.push(filter.accountId); }
  const d = db.get();
  return db.all('SELECT b.*, d.original_name AS doc_name, d.detected_format AS doc_format FROM import_batches b JOIN documents d ON d.id = b.document_id' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY b.updated_at DESC LIMIT 300', p)
    .map(function (b) { return Object.assign(pubBatch(b), { documentName: b.doc_name, documentFormat: b.doc_format }, readiness(d, b)); });
}

/**
 * Can this preview be approved in one click (no open blocker, no balance difference, no missing pages)?
 * Used to offer check boxes on the review list. Approving still re-checks everything on the server.
 */
function readiness(d, b) {
  if (b.status !== 'preview') return {};
  const block = blockers(d, b);
  let hold = block[0] || null;
  if (!hold && b.difference_cents != null && b.difference_cents !== 0) hold = 'The balance is off by ' + money.format(Math.abs(b.difference_cents)) + ' — open it to approve with a reason.';
  if (!hold) { const pp = pagesProblem(b); if (pp) hold = 'Pages are missing: ' + pp + ' — open it to approve with a reason.'; }
  return { approvable: !hold, holdReason: hold };
}

// ---------------------------------------------------------------- review edits

function editable(d, batchId, expectedVersion) {
  const b = d.prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId);
  if (!b) throw fail('not_found', 'Import not found.', 404);
  if (b.status !== 'preview') throw fail('not_editable', 'Only an import in preview can be changed (this one is ' + b.status + ').', 409);
  if (expectedVersion != null && Number(expectedVersion) !== b.version) throw fail('conflict', 'This import changed since you opened it. Reload and try again.', 409);
  return b;
}
function bump(d, batchId) { d.prepare('UPDATE import_batches SET version = version + 1, updated_at = ? WHERE id = ?').run(db.nowISO(), batchId); }

function updateBatch(actor, batchId, body) {
  body = body || {};
  return db.tx(function (d) {
    const b = editable(d, batchId, body.version);
    const set = {}, before = {}, after = {};
    // Re-sending the SAME account (e.g. "Save these" for other fields) never confirms it: only a different choice or the explicit confirmation does.
    if (body.accountId !== undefined && (body.accountId || null) === (b.account_id || null)) delete body.accountId;
    if (body.accountId !== undefined) {
      if (body.accountId && !d.prepare('SELECT 1 AS x FROM accounts WHERE id = ?').get(body.accountId)) throw fail('bad_account', 'That account was not found.');
      set.account_id = body.accountId || null;
      // Choosing (or re-choosing) the account in review IS Marcus's confirmation of it.
      set.account_confirmed = body.accountId ? 1 : 0;
      set.account_basis = body.accountId ? 'Confirmed by you in review' + (b.account_basis && !b.account_confirmed ? ' (the file’s own details were: ' + b.account_basis.replace(/\.$/, '') + ')' : '') + '.' : 'Choose which account this file is for.';
    } else if (body.confirmAccount === true && b.account_id) {
      set.account_confirmed = 1; set.account_basis = 'Confirmed by you in review.';
    }
    ['periodStart', 'periodEnd'].forEach(function (k) {
      if (body[k] === undefined) return;
      const v = body[k] ? String(body[k]) : null;
      if (v && !dates.valid(v)) throw fail('bad_date', 'Dates must be YYYY-MM-DD.');
      set[k === 'periodStart' ? 'period_start' : 'period_end'] = v;
    });
    ['opening', 'closing'].forEach(function (k) {
      if (body[k] === undefined) return;
      set[k + '_cents'] = body[k] === '' || body[k] == null ? null : money.parse(String(body[k]));
    });
    if (set.opening_cents !== undefined || set.closing_cents !== undefined) set.balance_source = 'entered_in_review';
    const ps = set.period_start !== undefined ? set.period_start : b.period_start, pe = set.period_end !== undefined ? set.period_end : b.period_end;
    if (ps && pe && ps > pe) throw fail('bad_period', 'The period must start before it ends.');
    const keys = Object.keys(set); if (!keys.length) return getBatch(batchId);
    keys.forEach(function (k) { before[k] = b[k]; after[k] = set[k]; });
    d.prepare('UPDATE import_batches SET ' + keys.map(function (k) { return k + ' = ?'; }).join(', ') + ' WHERE id = ?').run(...keys.map(function (k) { return set[k]; }), batchId);
    bump(d, batchId); recompute(d, batchId); dedupe.evaluateBatch(d, batchId);
    audit.record(actor, 'import_corrected', 'import_batch', batchId, { before: before, after: after, reason: body.reason || null });
    return getBatch(batchId);
  });
}

function rowValues(body, r) {
  const v = {};
  if (body.postedDate !== undefined) { if (!dates.valid(String(body.postedDate))) throw fail('bad_date', 'Dates must be YYYY-MM-DD.'); v.posted_date = String(body.postedDate); }
  if (body.description !== undefined) v.description = String(body.description || '').slice(0, 300);
  if (body.amount !== undefined) { const c = money.parse(String(body.amount)); if (c == null) throw fail('bad_amount', 'Enter an amount.'); v.amount_cents = c; }
  if (body.excluded !== undefined) v.excluded = body.excluded ? 1 : 0;
  if (body.pending !== undefined) v.pending = body.pending ? 1 : 0;
  if (r) {
    const issues = JSON.parse(r.issues || '[]').filter(function (i) {
      if ((i === 'unreadable_date' || i === 'year_unknown') && v.posted_date) return false;
      if ((i === 'unreadable_amount' || i === 'no_amount' || i === 'sign_unknown') && v.amount_cents !== undefined) return false;
      if (i === 'pending' && v.pending === 0) return false;
      return true;
    });
    v.issues = JSON.stringify(issues);
  }
  return v;
}

function updateRow(actor, batchId, rowId, body) {
  body = body || {};
  return db.tx(function (d) {
    editable(d, batchId, body.version);
    const r = d.prepare('SELECT * FROM staged_rows WHERE id = ? AND batch_id = ?').get(rowId, batchId);
    if (!r) throw fail('not_found', 'Row not found.', 404);
    const v = rowValues(body, r);
    const changedValue = v.posted_date !== undefined || v.description !== undefined || v.amount_cents !== undefined;
    const before = { postedDate: r.posted_date, description: r.description, amountCents: r.amount_cents, excluded: !!r.excluded, pending: !!r.pending };
    if (changedValue) { v.edited = 1; if (!r.original_json) v.original_json = JSON.stringify(before); }
    const keys = Object.keys(v);
    d.prepare('UPDATE staged_rows SET ' + keys.map(function (k) { return k + ' = ?'; }).join(', ') + ' WHERE id = ?').run(...keys.map(function (k) { return v[k]; }), rowId);
    bump(d, batchId); recompute(d, batchId); dedupe.evaluateBatch(d, batchId);
    const n = d.prepare('SELECT * FROM staged_rows WHERE id = ?').get(rowId);
    audit.record(actor, 'import_row_corrected', 'import_batch', batchId, { row: r.line_no, before: before, after: { postedDate: n.posted_date, description: n.description, amountCents: n.amount_cents, excluded: !!n.excluded, pending: !!n.pending }, reason: body.reason || null });
    return getBatch(batchId);
  });
}

function addRow(actor, batchId, body) {
  body = body || {};
  return db.tx(function (d) {
    editable(d, batchId, body.version);
    const v = rowValues(body, null);
    if (!v.posted_date || v.amount_cents === undefined) throw fail('incomplete', 'A missing row needs a date and an amount.');
    const max = d.prepare('SELECT MAX(line_no) AS m FROM staged_rows WHERE batch_id = ?').get(batchId);
    const ln = Math.max(1000000, ((max && max.m) || 0) + 1);
    d.prepare('INSERT INTO staged_rows (id, batch_id, line_no, page, posted_date, description, amount_cents, confidence, raw_text, issues, edited) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)')
      .run(db.id('srow'), batchId, ln, body.page == null ? null : Number(body.page) || null, v.posted_date, v.description || '', v.amount_cents, 'manual', 'Added by hand during review', '[]');
    bump(d, batchId); recompute(d, batchId); dedupe.evaluateBatch(d, batchId);
    audit.record(actor, 'import_row_added', 'import_batch', batchId, { after: { postedDate: v.posted_date, description: v.description || '', amountCents: v.amount_cents }, reason: body.reason || null });
    return getBatch(batchId);
  });
}

function decide(actor, batchId, body) {
  body = body || {};
  if (['same', 'different', null].indexOf(body.decision === undefined ? null : body.decision) < 0) throw fail('bad_decision', 'Decision must be "same" or "different".');
  return db.tx(function (d) {
    editable(d, batchId, body.version);
    const ids = body.all ? d.prepare("SELECT id FROM staged_rows WHERE batch_id = ? AND dup_status = 'possible' AND dup_decision IS NULL").all(batchId).map(function (x) { return x.id; }) : [body.rowId];
    const st = d.prepare("UPDATE staged_rows SET dup_decision = ? WHERE id = ? AND batch_id = ? AND dup_status = 'possible'");
    let n = 0; ids.forEach(function (id) { n += Number(st.run(body.decision || null, id, batchId).changes); });
    bump(d, batchId);
    audit.record(actor, 'duplicate_decided', 'import_batch', batchId, { rows: n, decision: body.decision || null, all: !!body.all });
    return getBatch(batchId);
  });
}

// ---------------------------------------------------------------- approve / reject / reverse

/** Marcus marks rows as checked against the original (one, several, or all — the audit log records which). */
function checkRows(actor, batchId, body) {
  body = body || {};
  return db.tx(function (d) {
    editable(d, batchId, body.version);
    const ids = body.all ? d.prepare('SELECT id FROM staged_rows WHERE batch_id = ? AND checked = 0').all(batchId).map(function (x) { return x.id; }) : (Array.isArray(body.rowIds) ? body.rowIds : [body.rowId]).map(String);
    const st = d.prepare('UPDATE staged_rows SET checked = ? WHERE id = ? AND batch_id = ?');
    let n = 0; ids.forEach(function (id) { n += Number(st.run(body.checked === false ? 0 : 1, id, batchId).changes); });
    bump(d, batchId);
    audit.record(actor, body.checked === false ? 'rows_unchecked' : 'rows_checked', 'import_batch', batchId, { rows: n, all: !!body.all });
    return getBatch(batchId);
  });
}

/**
 * Approve. Requires: every blocker cleared; Marcus's statement that he reviewed the rows against the original
 * (a balanced import can still hide offsetting misreads); a written reason for a balance difference or for
 * missing / unreadable pages. Such an approval is recorded as an unresolved EXCEPTION, never as validated.
 */
function approve(actor, batchId, body) {
  body = body || {};
  return db.tx(function (d) {
    const b0 = d.prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId);
    if (!b0) throw fail('not_found', 'Import not found.', 404);
    if (b0.status === 'approved') return { already: true, batch: getBatch(batchId).batch };
    editable(d, batchId, body.version);
    recompute(d, batchId);
    dedupe.evaluateBatch(d, batchId);   // fresh: something else may have been approved meanwhile
    const b = d.prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId);
    const block = blockers(d, b);
    if (block.length) throw fail('not_ready', 'This import is not ready: ' + block.join(' '), 409, { blockers: block });
    if (body.reviewed !== true) throw fail('review_required', 'Confirm that you compared the rows with the original statement.', 409);
    const reason = String(body.reason || '').trim();
    const exceptions = [];
    if (b.difference_cents != null && b.difference_cents !== 0) exceptions.push('balance difference of ' + money.format(b.difference_cents));
    const pp = pagesProblem(b); if (pp) exceptions.push(pp);
    if (exceptions.length && (!body.acceptDifference || reason.length < 10)) {
      throw fail('unbalanced', 'This import has an open problem: ' + exceptions.join('; ') + '. Find the missing or misread rows, or approve it as an exception with a written reason (it stays marked unresolved).', 409, { differenceCents: b.difference_cents, exceptions: exceptions });
    }
    const rows = d.prepare('SELECT * FROM staged_rows WHERE batch_id = ? ORDER BY line_no').all(batchId);
    const ts = db.nowISO();
    const insSrc = d.prepare('INSERT INTO source_transactions (id, batch_id, document_id, staged_row_id, account_id, line_no, page, posted_date, description, amount_cents, running_balance_cents, external_id, external_scope, txn_type, raw_text, source_format, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insTxn = d.prepare("INSERT INTO transactions (id, account_id, posted_date, description, amount_cents, state, status, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'actual', 'imported', 'unclassified', ?, ?)");
    const link = d.prepare('INSERT INTO transaction_sources (source_id, transaction_id, match_type, evidence, created_at) VALUES (?, ?, ?, ?, ?)');
    const hist = d.prepare('INSERT INTO match_events (id, source_id, from_transaction_id, to_transaction_id, action, reason, at, actor) VALUES (?, ?, NULL, ?, ?, ?, ?, ?)');
    const fmt = d.prepare('SELECT detected_format FROM documents WHERE id = ?').get(b.document_id).detected_format;
    const summary = { created: 0, matched: 0, skipped: 0, pending: 0, excluded: 0 };
    rows.forEach(function (r) {
      if (r.excluded) { summary.excluded++; return; }
      if (r.pending) { summary.pending++; return; }
      if (r.dup_status === 'possible' && r.dup_decision === 'same' && !r.dup_target_id) { summary.skipped++; return; }   // repeated bank id inside one file, judged a repeat
      const sid = db.id('src');
      insSrc.run(sid, batchId, b.document_id, r.id, b.account_id, r.line_no, r.page, r.posted_date, r.description, r.amount_cents, r.running_balance_cents, r.external_id, r.external_id ? b.external_scope : null, r.txn_type, r.raw_text, fmt, ts);
      if (r.dup_status === 'duplicate' && r.dup_target_id) {
        const mt = /bank transaction id/.test(r.dup_evidence || '') ? 'external_id' : 'matched';
        link.run(sid, r.dup_target_id, mt, r.dup_evidence, ts); hist.run(db.id('mev'), sid, r.dup_target_id, 'auto_match:' + mt, r.dup_evidence, ts, actor); summary.matched++;
      } else if (r.dup_status === 'possible' && r.dup_decision === 'same' && r.dup_target_id) {
        link.run(sid, r.dup_target_id, 'confirmed_same', r.dup_evidence, ts); hist.run(db.id('mev'), sid, r.dup_target_id, 'confirmed_same', r.dup_evidence, ts, actor); summary.matched++;
      } else {
        const tid = db.id('txn'); insTxn.run(tid, b.account_id, r.posted_date, r.description, r.amount_cents, ts, ts); link.run(sid, tid, 'created', null, ts);
        hist.run(db.id('mev'), sid, tid, 'created', r.dup_status === 'possible' ? 'You said it is a different transaction' : null, ts, actor); summary.created++;
      }
    });
    const validation = exceptions.length ? 'exception' : (b.opening_cents != null && b.closing_cents != null && b.difference_cents === 0 ? 'validated' : 'unvalidated');
    if (b.period_start && b.period_end) {
      d.prepare('INSERT INTO statement_periods (id, account_id, batch_id, document_id, period_start, period_end, opening_cents, closing_cents, balance_source, difference_cents, status, created_at, validation, exception_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(db.id('per'), b.account_id, batchId, b.document_id, b.period_start, b.period_end, b.opening_cents, b.closing_cents, b.balance_source, b.difference_cents, 'active', ts, validation, exceptions.length ? exceptions.join('; ') + ' — ' + reason : null);
    }
    // The file's account identifier becomes a Marcus-confirmed mapping (fingerprint only, never the number).
    if (b.account_fingerprint && b.account_confirmed) {
      let label = null; try { label = JSON.parse(b.account_hint || '{}').identityLabel || null; } catch (e) { label = null; }
      d.prepare('INSERT OR IGNORE INTO account_identifiers (id, account_id, kind, fingerprint, label, confirmed_at, confirmed_by) VALUES (?, ?, ?, ?, ?, ?, ?)').run(db.id('aid'), b.account_id, b.account_fp_kind, b.account_fingerprint, label, ts, actor);
    }
    const ack = { reviewed: true, at: ts, by: actor, exceptions: exceptions, reason: exceptions.length ? reason : null, rowsCheckedAll: rowCheckAll(b), bulk: body.bulk === true };
    d.prepare("UPDATE import_batches SET status = 'approved', approved_at = ?, approved_by = ?, review_ack = ?, version = version + 1, updated_at = ? WHERE id = ?").run(ts, actor, JSON.stringify(ack), ts, batchId);
    const left = d.prepare("SELECT COUNT(*) AS n FROM import_batches WHERE document_id = ? AND status IN ('preview','needs_ocr','queued','extracting')").get(b.document_id).n;
    d.prepare('UPDATE documents SET status = ? WHERE id = ?').run(left ? 'needs_review' : 'imported', b.document_id);
    audit.record(actor, 'import_approved', 'import_batch', batchId, Object.assign({ account: b.account_id, accountBasis: b.account_basis, period: [b.period_start, b.period_end], validation: validation, differenceCents: b.difference_cents, exceptions: exceptions, exceptionReason: exceptions.length ? reason : null }, summary));
    try { require('./transfers').suggest(d); } catch (e) { /* suggestions are optional */ }
    return { already: false, summary: summary, validation: validation, batch: pubBatch(d.prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId)) };
  });
}

/**
 * Read waiting statements again after the reader was improved. Only previews nobody has touched are re-read: any
 * correction, row check, duplicate decision, excluded row or hand-entered figure (anything in the audit log for that
 * import, or balances typed in review) leaves it alone, so no review work is ever thrown away.
 */
function rereadWaiting(actor) {
  const d = db.get();
  const batches = d.prepare("SELECT * FROM import_batches WHERE status = 'preview' AND method = 'pdf_text'").all();
  const docs = {};
  // Choosing or confirming the account is not an edit of what was read; it is kept and passed along to the new read. Anything else is.
  const ACCOUNT_ONLY = ['account_id', 'account_confirmed', 'account_basis'];
  const edited = function (b) {
    return d.prepare("SELECT action, details FROM audit_log WHERE entity = 'import_batch' AND entity_id = ?").all(b.id).some(function (e) {
      if (e.action !== 'import_corrected') return true;
      let after = null; try { after = JSON.parse(e.details || '{}').after; } catch (x) { after = null; }
      return !after || Object.keys(after).some(function (k) { return ACCOUNT_ONLY.indexOf(k) < 0; });
    });
  };
  batches.forEach(function (b) {
    const touched = b.balance_source === 'entered_in_review'
      || edited(b)
      || d.prepare('SELECT 1 AS x FROM staged_rows WHERE batch_id = ? AND (edited = 1 OR checked = 1 OR excluded = 1 OR dup_decision IS NOT NULL) LIMIT 1').get(b.id);
    docs[b.document_id] = docs[b.document_id] || { touched: false, accountId: null };
    if (touched) docs[b.document_id].touched = true;
    if (b.account_id && b.account_confirmed && !docs[b.document_id].accountId) docs[b.document_id].accountId = b.account_id;
  });
  let queued = 0, left = 0;
  Object.keys(docs).forEach(function (docId) {
    if (docs[docId].touched) { left++; return; }
    try { if (queueForDocument(docId, docs[docId].accountId ? { accountId: docs[docId].accountId } : null)) queued++; } catch (e) { left++; }
  });
  audit.record(actor, 'imports_reread_waiting', 'import_batch', null, { queued: queued, leftAlone: left });
  return { queued: queued, leftAlone: left };
}

/**
 * Approve several imports in one go. The one statement "I compared the rows with the original" covers each of them
 * and is recorded on each approval (bulk: true). Every import is approved on its own, by the same rules as a single
 * approval: one that has an open blocker, a balance difference, missing pages or changed since it was listed is
 * skipped with its reason and left for individual review. Nothing here can approve an exception.
 */
function approveMany(actor, body) {
  body = body || {};
  if (body.reviewed !== true) throw fail('review_required', 'Confirm that you compared the rows of each selected statement with its original.', 409);
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) throw fail('nothing_selected', 'Choose at least one import.', 400);
  if (items.length > 200) throw fail('too_many', 'Approve up to 200 at a time.', 400);
  const seen = {}, results = [];
  items.forEach(function (it) {
    const id = String(it && it.id || '');
    if (!id || seen[id]) return; seen[id] = 1;
    const row = db.get().prepare('SELECT b.status, d.original_name AS name FROM import_batches b JOIN documents d ON d.id = b.document_id WHERE b.id = ?').get(id);
    const res = { id: id, name: row ? row.name : null };
    const rb = db.get().prepare('SELECT * FROM import_batches WHERE id = ?').get(id), rd = rb ? readiness(db.get(), rb) : {};
    if (rd.holdReason) { res.ok = false; res.reason = rd.holdReason; results.push(res); return; }   // same rule the list used to offer the check box
    try {
      const x = approve(actor, id, { version: it.version, reviewed: true, bulk: true });
      res.ok = true; res.already = !!x.already; res.validation = x.validation || null; res.created = x.summary ? x.summary.created : 0; res.matched = x.summary ? x.summary.matched : 0;
    } catch (e) {
      res.ok = false; res.reason = e.friendly || e.message || 'Could not be approved.';
    }
    results.push(res);
  });
  const done = results.filter(function (r) { return r.ok && !r.already; }).length;
  audit.record(actor, 'imports_bulk_approved', 'import_batch', null, { selected: results.length, approved: done, skipped: results.filter(function (r) { return !r.ok; }).length, ids: results.filter(function (r) { return r.ok && !r.already; }).map(function (r) { return r.id; }) });
  return { results: results, approved: done, skipped: results.filter(function (r) { return !r.ok; }).length };
}

function reject(actor, batchId, body) {
  return db.tx(function (d) {
    const b = d.prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId);
    if (!b) throw fail('not_found', 'Import not found.', 404);
    if (['approved', 'reversed'].indexOf(b.status) >= 0) throw fail('not_editable', 'An approved import is reversed, not rejected.', 409);
    const n = d.prepare('SELECT COUNT(*) AS n FROM staged_rows WHERE batch_id = ?').get(batchId).n;
    // A rejected reading is not kept: its extracted rows are deleted (the original document stays, and can be read again).
    d.prepare('DELETE FROM staged_rows WHERE batch_id = ?').run(batchId);
    d.prepare("UPDATE import_batches SET status = 'rejected', row_count = 0, version = version + 1, updated_at = ? WHERE id = ?").run(db.nowISO(), batchId);
    audit.record(actor, 'import_rejected', 'import_batch', batchId, { reason: (body && body.reason) || null, extractedRowsDeleted: n });
    return getBatch(batchId);
  });
}

/**
 * Undo an approved import without erasing history: its source records are marked reversed, and every
 * transaction that has no other evidence left is VOIDED (kept, never deleted). Transactions that are also
 * evidenced by another document stay. Reconciled transactions block the reversal.
 */
function reverse(actor, batchId, body) {
  body = body || {};
  if (String(body.reason || '').trim().length < 5) throw fail('reason_required', 'Say why this import is being reversed.');
  return db.tx(function (d) {
    const b = d.prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId);
    if (!b) throw fail('not_found', 'Import not found.', 404);
    if (b.status !== 'approved') throw fail('not_approved', 'Only an approved import can be reversed.', 409);
    const srcs = d.prepare('SELECT s.id, ts.transaction_id FROM source_transactions s JOIN transaction_sources ts ON ts.source_id = s.id WHERE s.batch_id = ? AND s.reversed_at IS NULL').all(batchId);
    const tids = Array.from(new Set(srcs.map(function (s) { return s.transaction_id; })));
    const rec = tids.filter(function (t) { const x = d.prepare('SELECT status FROM transactions WHERE id = ?').get(t); return x && x.status === 'reconciled'; });
    if (rec.length) throw fail('reconciled', rec.length + ' transaction(s) from this import are reconciled. Reopen that reconciliation first.', 409);
    const ts = db.nowISO();
    d.prepare('UPDATE source_transactions SET reversed_at = ? WHERE batch_id = ? AND reversed_at IS NULL').run(ts, batchId);
    let voided = 0;
    tids.forEach(function (t) {
      const live = d.prepare('SELECT COUNT(*) AS n FROM transaction_sources ts JOIN source_transactions s ON s.id = ts.source_id WHERE ts.transaction_id = ? AND s.reversed_at IS NULL').get(t).n;
      if (!live) { d.prepare("UPDATE transactions SET status = 'voided', version = version + 1, updated_at = ? WHERE id = ?").run(ts, t); voided++; }
    });
    d.prepare("UPDATE statement_periods SET status = 'reversed' WHERE batch_id = ?").run(batchId);
    d.prepare("UPDATE import_batches SET status = 'reversed', version = version + 1, updated_at = ? WHERE id = ?").run(ts, batchId);
    d.prepare("UPDATE documents SET status = 'reversed' WHERE id = ? AND NOT EXISTS (SELECT 1 FROM import_batches WHERE document_id = ? AND status = 'approved')").run(b.document_id, b.document_id);
    audit.record(actor, 'import_reversed', 'import_batch', batchId, { reason: String(body.reason).trim(), sourceRecords: srcs.length, transactionsVoided: voided, transactionsKept: tids.length - voided });
    return { voided: voided, kept: tids.length - voided };
  });
}

module.exports = { queueForDocument: queueForDocument, extractJob: extractJob, getBatch: getBatch, listBatches: listBatches, updateBatch: updateBatch, updateRow: updateRow, addRow: addRow,
  decide: decide, checkRows: checkRows, approve: approve, approveMany: approveMany, rereadWaiting: rereadWaiting, resolveAccount: resolveAccount, fileIdentity: fileIdentity, reject: reject, reverse: reverse, recompute: recompute, STATEMENT_KINDS: STATEMENT_KINDS };
