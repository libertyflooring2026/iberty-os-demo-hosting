'use strict';
/**
 * Which system is the official record for each kind of financial data, and what Liberty OS does with it.
 * Liberty OS is NOT a second general ledger: it keeps original evidence, a normalized operational mirror,
 * matches, review workpapers and (later) forecasts. Anything that must be "official" goes to QuickBooks,
 * and only through an explicit, previewed, Marcus-approved action (Phase 2+; nothing writes to QuickBooks today).
 */
const MATRIX = [
  { data: 'Chart of accounts & categories', official: 'QuickBooks', liberty: 'Registry of bank/card/loan accounts as they appear on statements, each mapped to its QuickBooks account (mapping arrives with the QuickBooks connection).' },
  { data: 'Bank & card transactions', official: 'The bank/card statement is the evidence; QuickBooks holds the official categorized entries', liberty: 'Original statements + immutable source records + ONE normalized transaction per real event (operational mirror, never posted). Matched to QuickBooks entries in Phase 2.' },
  { data: 'Statement balances & periods', official: 'The bank/card statement', liberty: 'Recorded per statement period; used for import checks, coverage and reconciliation workpapers.' },
  { data: 'Reconciliation', official: 'QuickBooks (its own Reconcile screen — the API exposes no reconciliation functions)', liberty: 'Reconciliation WORKPAPERS that show matched/unmatched items and differences (Phase 2). Not an official QuickBooks reconciliation.' },
  { data: 'Customers', official: 'QuickBooks for accounting; Imported for the CRM/operational record', liberty: 'Links QuickBooks customers to Imported/Blue Heron clients (Phase 2–3).' },
  { data: 'Jobs & quotes', official: 'Imported (jobs/scheduling) and Catalog (estimate pricing)', liberty: 'Job-cost ANALYSIS: quoted vs. actual, built from QuickBooks/bank evidence (Phase 3).' },
  { data: 'Invoices, payments, bills, vendor credits', official: 'QuickBooks', liberty: 'Read-only copies for aging, deposits and forecasting (Phase 2–3).' },
  { data: 'Receipts & supporting documents', official: 'Liberty OS stores the original evidence', liberty: 'Encrypted originals, linked to the bank/card transaction and QuickBooks entry they support. A receipt never creates a second expense.' },
  { data: 'Loans & credit lines', official: 'The lender’s statements / payoff letters; QuickBooks for the books', liberty: 'Terms, amortization and payoff MODELS (Phase 3) — never a lender payoff quote.' },
  { data: 'Forecasts & budgets', official: 'Liberty OS', liberty: 'Versioned forecasts and budgets, always labelled as forecast (Phase 4).' },
];

const STATES = [
  { state: 'imported', meaning: 'Read from a document and approved into the operational mirror. Not categorized or reconciled.' },
  { state: 'reviewed', meaning: 'Marcus confirmed something about it (e.g. a transfer).' },
  { state: 'reconciled', meaning: 'Tied out in an approved Blue Heron reconciliation workpaper (Phase 2).' },
  { state: 'voided', meaning: 'Its import was reversed and no other evidence supports it. Kept for history, excluded from totals.' },
  { state: 'draft / preview', meaning: 'Extracted rows still under review — never counted anywhere.' },
  { state: 'forecast', meaning: 'Projected, not actual (Phase 4).' },
];

module.exports = { MATRIX: MATRIX, STATES: STATES };
