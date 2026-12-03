'use strict';
/**
 * Versioned schema for the Financial Command Center (SQLite).
 *
 * RULES
 *  - Never edit a migration that has shipped. Add a new one with the next version number.
 *    (Each applied migration's checksum is stored; a changed one is reported at start-up.)
 *  - Each migration runs inside one transaction: it applies completely or not at all.
 *  - Before any pending migration runs, a full copy of the database is written next to it
 *    (finance.pre-v<N>.db). ROLLBACK PLAN: stop the app, replace finance.db with that copy,
 *    deploy the previous app version. `down` below documents what each version adds.
 *
 * DATA LAYERS (kept in separate tables on purpose — see FINANCE.md):
 *  documents            original files exactly as uploaded (encrypted on disk, SHA-256 fingerprint)
 *  import_batches       one extraction attempt of one document (or one account inside a multi-account file)
 *  staged_rows          what was read from the document, editable during review, never trusted until approved
 *  source_transactions  approved, immutable source records (one per approved row, linked to its document line)
 *  transactions         the normalized operational mirror: ONE row per real-world bank/card event
 *  transaction_sources  the matches: which source records evidence which normalized transaction
 *  classifications      what a transaction is (transfer, card payment, ...) — suggested vs approved
 *  statement_periods    approved statement periods with their opening/closing balances (coverage + continuity)
 *  audit_log            hash-chained record of every material change and sensitive access
 * Money is always INTEGER cents.
 */

const MIGRATIONS = [
  {
    version: 1,
    name: 'initial financial foundation',
    down: 'DROP all tables listed in this migration (restore finance.pre-v1.db instead — it is empty).',
    sql: `
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE owner_auth (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  emp_id TEXT NOT NULL,
  pass_hash TEXT NOT NULL,
  pass_salt TEXT NOT NULL,
  totp_secret_enc TEXT NOT NULL,
  totp_last_step INTEGER NOT NULL DEFAULT 0,
  recovery_json TEXT NOT NULL,
  enrolled_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE auth_pending (
  id TEXT PRIMARY KEY,
  emp_id TEXT NOT NULL,
  totp_secret_enc TEXT NOT NULL,
  reset INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  emp_id TEXT NOT NULL,
  user_token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  recent_auth_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE auth_failures (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  locks INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id TEXT,
  details TEXT,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  institution TEXT,
  type TEXT NOT NULL CHECK (type IN ('checking','savings','credit_card','line_of_credit','loan','other')),
  last4 TEXT,
  currency TEXT NOT NULL DEFAULT 'USD',
  opening_balance_cents INTEGER,
  opening_balance_date TEXT,
  opening_balance_status TEXT NOT NULL DEFAULT 'none' CHECK (opening_balance_status IN ('none','draft','reviewed')),
  opening_reviewed_at TEXT,
  opening_evidence_doc TEXT,
  qbo_account_ref TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('statement','receipt','vendor_invoice','credit_memo','loan_statement','other')),
  original_name TEXT,
  mime TEXT,
  detected_format TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  storage_path TEXT NOT NULL,
  key_id TEXT NOT NULL,
  account_id TEXT REFERENCES accounts(id),
  uploaded_at TEXT NOT NULL,
  uploaded_by TEXT NOT NULL,
  status TEXT NOT NULL,
  status_detail TEXT,
  upload_count INTEGER NOT NULL DEFAULT 1,
  last_uploaded_at TEXT NOT NULL
);

CREATE TABLE import_batches (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id),
  part INTEGER NOT NULL DEFAULT 0,
  account_id TEXT REFERENCES accounts(id),
  status TEXT NOT NULL CHECK (status IN ('queued','extracting','needs_ocr','preview','approved','rejected','failed','reversed')),
  method TEXT,
  method_detail TEXT,
  period_start TEXT,
  period_end TEXT,
  opening_cents INTEGER,
  closing_cents INTEGER,
  balance_source TEXT,
  sign_mode TEXT NOT NULL DEFAULT 'as_is',
  csv_mapping TEXT,
  account_hint TEXT,
  pages_total INTEGER,
  pages_with_text INTEGER,
  row_count INTEGER,
  sum_cents INTEGER,
  computed_closing_cents INTEGER,
  difference_cents INTEGER,
  confidence TEXT,
  warnings TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  approved_at TEXT,
  approved_by TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (document_id, part)
);

CREATE TABLE staged_rows (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  page INTEGER,
  posted_date TEXT,
  description TEXT,
  amount_cents INTEGER,
  running_balance_cents INTEGER,
  external_id TEXT,
  txn_type TEXT,
  pending INTEGER NOT NULL DEFAULT 0,
  confidence TEXT,
  raw_text TEXT,
  issues TEXT,
  edited INTEGER NOT NULL DEFAULT 0,
  original_json TEXT,
  excluded INTEGER NOT NULL DEFAULT 0,
  dup_status TEXT NOT NULL DEFAULT 'new' CHECK (dup_status IN ('new','duplicate','possible')),
  dup_target_id TEXT,
  dup_evidence TEXT,
  dup_decision TEXT CHECK (dup_decision IS NULL OR dup_decision IN ('same','different')),
  UNIQUE (batch_id, line_no)
);
CREATE INDEX staged_rows_batch ON staged_rows(batch_id);

CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  posted_date TEXT NOT NULL,
  description TEXT,
  amount_cents INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'actual' CHECK (state IN ('actual','forecast','draft')),
  status TEXT NOT NULL CHECK (status IN ('imported','reviewed','reconciled','voided')),
  kind TEXT NOT NULL DEFAULT 'unclassified',
  transfer_group TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX transactions_account_date ON transactions(account_id, posted_date);
CREATE INDEX transactions_amount ON transactions(account_id, amount_cents);

CREATE TABLE source_transactions (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES import_batches(id),
  document_id TEXT NOT NULL REFERENCES documents(id),
  staged_row_id TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  line_no INTEGER,
  page INTEGER,
  posted_date TEXT NOT NULL,
  description TEXT,
  amount_cents INTEGER NOT NULL,
  running_balance_cents INTEGER,
  external_id TEXT,
  txn_type TEXT,
  raw_text TEXT,
  source_format TEXT,
  created_at TEXT NOT NULL,
  reversed_at TEXT
);
CREATE INDEX source_ext ON source_transactions(account_id, external_id);
CREATE INDEX source_doc ON source_transactions(document_id);

CREATE TABLE transaction_sources (
  source_id TEXT PRIMARY KEY REFERENCES source_transactions(id),
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  match_type TEXT NOT NULL CHECK (match_type IN ('created','external_id','matched','confirmed_same')),
  evidence TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX transaction_sources_txn ON transaction_sources(transaction_id);

CREATE TABLE classifications (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  kind TEXT NOT NULL,
  category TEXT,
  group_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('suggested','approved','rejected','superseded')),
  basis TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT
);
CREATE INDEX classifications_txn ON classifications(transaction_id);

CREATE TABLE statement_periods (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  batch_id TEXT NOT NULL UNIQUE REFERENCES import_batches(id),
  document_id TEXT NOT NULL REFERENCES documents(id),
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  opening_cents INTEGER,
  closing_cents INTEGER,
  balance_source TEXT,
  difference_cents INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','reversed')),
  created_at TEXT NOT NULL
);
CREATE INDEX statement_periods_account ON statement_periods(account_id, period_start);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','done','failed')),
  payload TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  progress TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at INTEGER
);
CREATE UNIQUE INDEX jobs_one_active ON jobs(type, ref_id) WHERE status IN ('queued','running');
`,
  },
  {
    version: 2,
    name: 'release readiness: scoped ids, confirmed account mappings, match history, review and validation states',
    down: 'Restore finance.pre-v2.db (written automatically before this migration ran).',
    sql: `
-- External ids are only comparable inside the same provider/institution AND account.
ALTER TABLE source_transactions ADD COLUMN external_scope TEXT;
CREATE INDEX source_ext_scope ON source_transactions(account_id, external_scope, external_id);

-- Account identification: protected fingerprints of full account identifiers (keyed HMAC, never the number itself),
-- mapped to a Blue Heron account only when Marcus confirmed it.
CREATE TABLE account_identifiers (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  label TEXT,
  confirmed_at TEXT NOT NULL,
  confirmed_by TEXT NOT NULL,
  UNIQUE (kind, fingerprint, account_id)
);
ALTER TABLE import_batches ADD COLUMN account_basis TEXT;
ALTER TABLE import_batches ADD COLUMN account_confirmed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE import_batches ADD COLUMN account_fingerprint TEXT;
ALTER TABLE import_batches ADD COLUMN account_fp_kind TEXT;
ALTER TABLE import_batches ADD COLUMN external_scope TEXT;
ALTER TABLE import_batches ADD COLUMN pages_expected INTEGER;
ALTER TABLE import_batches ADD COLUMN review_ack TEXT;

-- Rows Marcus explicitly checked (low-confidence / OCR / AI rows).
ALTER TABLE staged_rows ADD COLUMN checked INTEGER NOT NULL DEFAULT 0;

-- Statement validation is separate from approval: validated | unvalidated (no balances) | exception (approved with a written,
-- still-unresolved difference). Nothing is ever "reconciled" by an import.
ALTER TABLE statement_periods ADD COLUMN validation TEXT NOT NULL DEFAULT 'unvalidated';
ALTER TABLE statement_periods ADD COLUMN exception_reason TEXT;

-- History of every match and un-match (a source record moving between transactions).
CREATE TABLE match_events (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES source_transactions(id),
  from_transaction_id TEXT,
  to_transaction_id TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL
);
CREATE INDEX match_events_source ON match_events(source_id);

-- Single-use enrollment: a pending set-up only finishes against the enrollment generation it started from.
ALTER TABLE auth_pending ADD COLUMN generation TEXT;
`,
  },
  {
    version: 3,
    name: 'finance on its own origin: cookie sessions bound to the owner\'s credential version',
    down: 'Restore finance.pre-v3.db (written automatically before this migration ran).',
    sql: `
-- Sessions now live in a host-only cookie on the finance origin. They are bound to the owner's PIN version
-- (a PIN change or reset ends them). Sessions created before this version cannot be used and are revoked.
ALTER TABLE sessions ADD COLUMN cred_ver INTEGER;
UPDATE sessions SET revoked_at = CAST(strftime('%s','now') AS INTEGER) * 1000 WHERE revoked_at IS NULL;
`,
  },
  {
    version: 4,
    name: 'live bank and card connections (Plaid): connections, linked accounts, live transactions',
    down: 'Restore finance.pre-v4.db (written automatically before this migration ran).',
    sql: `
-- One row per bank login Marcus linked (a Plaid "item"). The access token is stored ENCRYPTED (FIN_DATA_KEY), never in clear text.
CREATE TABLE bank_connections (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL UNIQUE,
  institution_id TEXT,
  institution_name TEXT NOT NULL,
  access_token_enc TEXT NOT NULL,
  cursor TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','needs_relogin','error','removed')),
  status_detail TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  last_sync_at TEXT,
  last_sync_ok_at TEXT,
  last_sync_added INTEGER,
  removed_at TEXT
);

-- Each account under a connection, and the Blue Heron account it feeds (the same accounts statements are uploaded to).
CREATE TABLE bank_accounts (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES bank_connections(id),
  provider_account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  official_name TEXT,
  mask TEXT,
  type TEXT,
  subtype TEXT,
  account_id TEXT REFERENCES accounts(id),
  current_cents INTEGER,
  available_cents INTEGER,
  limit_cents INTEGER,
  balance_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (connection_id, provider_account_id)
);

-- Transactions as the bank reports them, day by day. These are NOT statement evidence: they stay separate from "transactions"
-- (which come only from approved statements) until a statement confirms them. Amounts: money out is negative.
CREATE TABLE live_transactions (
  id TEXT PRIMARY KEY,
  bank_account_id TEXT NOT NULL REFERENCES bank_accounts(id),
  provider_txn_id TEXT NOT NULL UNIQUE,
  pending_txn_id TEXT,
  posted_date TEXT NOT NULL,
  authorized_date TEXT,
  description TEXT,
  merchant TEXT,
  category TEXT,
  amount_cents INTEGER NOT NULL,
  pending INTEGER NOT NULL DEFAULT 0,
  removed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX live_txn_account_date ON live_transactions(bank_account_id, posted_date);
CREATE INDEX live_txn_date ON live_transactions(posted_date);

-- A "link a bank" session on Plaid's own page: remembered until it finishes, so a returning check can pick up the result.
CREATE TABLE link_sessions (
  id TEXT PRIMARY KEY,
  link_token_enc TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','done','exited','expired')),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  finished_at TEXT,
  result TEXT
);
`,
  },
];

module.exports = { MIGRATIONS: MIGRATIONS };
