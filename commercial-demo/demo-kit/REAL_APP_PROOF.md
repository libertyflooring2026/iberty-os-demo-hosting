# Liberty OS operating-app demo — proof run

Run: 2026-12-03T17:21 → 2026-12-03T18:21. Failures: **0**.


## oakstone

### 18 months

| Month | Office calendar | Installs | Quotes | Invoices | Payments | POs | Payroll lines | Jobs done |
|---|---|---|---|---|---|---|---|---|
| 2025-07 | 74 | 15 | 33 | 13 | 25 | 34 | 10 | 15 |
| 2025-08 | 67 | 10 | 35 | 11 | 25 | 28 | 31 | 10 |
| 2025-09 | 85 | 17 | 45 | 16 | 32 | 41 | 22 | 16 |
| 2025-10 | 79 | 22 | 32 | 22 | 40 | 46 | 38 | 23 |
| 2025-11 | 68 | 18 | 28 | 20 | 31 | 34 | 36 | 17 |
| 2025-12 | 68 | 14 | 29 | 13 | 30 | 20 | 32 | 15 |
| 2026-01 | 58 | 10 | 26 | 12 | 20 | 22 | 26 | 10 |
| 2026-02 | 52 | 9 | 23 | 6 | 22 | 25 | 19 | 8 |
| 2026-03 | 73 | 15 | 30 | 15 | 22 | 30 | 25 | 16 |
| 2026-04 | 73 | 13 | 34 | 13 | 28 | 36 | 24 | 13 |
| 2026-05 | 69 | 12 | 37 | 14 | 25 | 18 | 30 | 12 |
| 2026-06 | 76 | 12 | 36 | 12 | 27 | 28 | 22 | 12 |
| 2026-07 | 80 | 16 | 30 | 14 | 32 | 43 | 26 | 15 |
| 2026-08 | 73 | 16 | 30 | 20 | 31 | 31 | 34 | 17 |
| 2026-09 | 83 | 15 | 36 | 13 | 26 | 34 | 31 | 15 |
| 2026-10 | 88 | 15 | 46 | 14 | 29 | 43 | 32 | 15 |
| 2026-11 | 90 | 20 | 39 | 20 | 28 | 36 | 21 | 19 |
| 2026-12 | 26 | 10 | 0 | 0 | 3 | 0 | 0 | 0 |

Coming up: {'INSTALLATION': 9, 'MEASUREMENT': 7, 'INTERNAL_TASK': 2, 'NETWORKING': 6, 'MEETING': 3}

### Figures that must agree

- Receivables: {'invoices': 248, 'mismatched': 0, 'examples': [], 'openFromInvoices': 74550.77, 'agingTotal': 74550.77}
- Job profit: {'jobs': 239, 'needsUpdate': 9} totals {'jobs': 239, 'revenue': 1301994.11, 'material': 428239.14, 'vendorTax': 0, 'freight': 21597.25, 'installer': 274733.05, 'commission': 128566.95, 'grossProfit': 577424.67, 'net': 448857.72, 'estimated': 0, 'withChecks': 0, 'grossMargin': 44.3, 'netMargin': 34.5, 'compared': {'jobs': 239, 'soldMargin': 44.3, 'actualMargin': 44.3}, 'needsUpdate': 9}
- Payroll: {'entries': 459, 'unexplainedChanges': 0, 'checks': 169}
- Purchase orders: {'count': 562, 'receivedWithoutBillBeforeThisMonth': 6}

### End to end

- Quick Quote: {'quoteId': 'q_mx7u366f_53pktk', 'quoteNo': 1592, 'total': 4511.857090909092, 'clientId': 'c_mx7u3650_vr4x2s', 'quickClient': 'c_mx7u3650_vr4x2s'}
- Sent: {'token': 'gx7dx4tyjx', 'link': 'http://127.0.0.1:4611/q/gx7dx4tyjx', 'error': None} · outbox 300
- Deposit: Paid (simulated) — Visa ···4242 (simulated). The business sees it in Payments and on the invoice.
- Job: job_q_q_mx7u366f_53pktk · work order: {'token': 'xv9zc2wyj6'}
- Invoice: {'number': 'INV-1249', 'invoiceId': 'inv_b17e68542d3f'} · after payment: {'balance': 0, 'status': 'paid'}
- Job profit row: {'jobNo': '460', 'revenue': {'source': 'invoice', 'invoices': ['INV-1249'], 'contract': 4243.56, 'changes': 0, 'charges': 0, 'credits': 0, 'net': 4243.56, 'salesTax': 318.27}, 'checks': ['PO-1563 (Demo Mills) has no vendor invoice yet: counted at the PO’s $1370.38.', 'PO-1564 (Demo Supply Co.) has no vendor invoice yet: counted at the PO’s $89.28.', 'Installer pay not approved on payroll yet: counted at the work order’s figure.']}

### Persistence and reset

- {'beforeRestart': True, 'afterStopFile': True, 'afterRestart': True, 'reset': {'seedQuotes': 591, 'quotesAfterReset': 591, 'proofClientGone': True}, 'browserDroppedOldCopy': True}

## cedarline

### 18 months

| Month | Office calendar | Installs | Quotes | Invoices | Payments | POs | Payroll lines | Jobs done |
|---|---|---|---|---|---|---|---|---|
| 2025-07 | 188 | 25 | 94 | 24 | 38 | 68 | 16 | 24 |
| 2025-08 | 169 | 29 | 69 | 27 | 50 | 66 | 45 | 26 |
| 2025-09 | 140 | 33 | 53 | 29 | 54 | 56 | 53 | 33 |
| 2025-10 | 181 | 25 | 82 | 26 | 55 | 50 | 63 | 26 |
| 2025-11 | 144 | 21 | 61 | 22 | 39 | 55 | 43 | 20 |
| 2025-12 | 119 | 21 | 50 | 19 | 38 | 53 | 39 | 17 |
| 2026-01 | 156 | 30 | 63 | 29 | 55 | 68 | 56 | 30 |
| 2026-02 | 143 | 30 | 51 | 29 | 48 | 50 | 60 | 29 |
| 2026-03 | 169 | 22 | 86 | 23 | 55 | 76 | 40 | 22 |
| 2026-04 | 203 | 43 | 81 | 40 | 70 | 91 | 67 | 42 |
| 2026-05 | 168 | 32 | 74 | 33 | 77 | 69 | 77 | 31 |
| 2026-06 | 160 | 37 | 70 | 37 | 69 | 72 | 63 | 38 |
| 2026-07 | 154 | 36 | 60 | 32 | 67 | 65 | 68 | 34 |
| 2026-08 | 127 | 27 | 55 | 29 | 53 | 50 | 62 | 26 |
| 2026-09 | 136 | 23 | 58 | 25 | 43 | 47 | 53 | 26 |
| 2026-10 | 176 | 24 | 88 | 20 | 54 | 78 | 37 | 23 |
| 2026-11 | 138 | 35 | 57 | 39 | 55 | 50 | 60 | 35 |
| 2026-12 | 47 | 13 | 0 | 0 | 8 | 0 | 0 | 0 |

Coming up: {'INSTALLATION': 11, 'DELIVERY': 4, 'MEASUREMENT': 14, 'INTERNAL_TASK': 2, 'NETWORKING': 14, 'MEETING': 3}

### Figures that must agree

- Receivables: {'invoices': 483, 'mismatched': 0, 'examples': [], 'openFromInvoices': 192445.38, 'agingTotal': 192445.38}
- Job profit: {'jobs': 466, 'needsUpdate': 17} totals {'jobs': 466, 'revenue': 3928556.33, 'material': 1179406.84, 'vendorTax': 0, 'freight': 43714.9, 'installer': 869000.22, 'commission': 424655.93, 'grossProfit': 1836434.37, 'net': 1411778.44, 'estimated': 0, 'withChecks': 0, 'grossMargin': 46.7, 'netMargin': 35.9, 'compared': {'jobs': 466, 'soldMargin': 46.2, 'actualMargin': 46.7}, 'needsUpdate': 17}
- Payroll: {'entries': 902, 'unexplainedChanges': 0, 'checks': 310}
- Purchase orders: {'count': 1084, 'receivedWithoutBillBeforeThisMonth': 7}

### End to end

- Quick Quote: {'quoteId': 'q_mx7uqnlv_7yzdf3', 'quoteNo': 2201, 'total': 3548.415, 'clientId': 'c_mx7uqnjs_jp5dg8', 'quickClient': 'c_mx7uqnjs_jp5dg8'}
- Sent: {'token': 'txn7xhtpgr', 'link': 'http://127.0.0.1:4612/q/txn7xhtpgr', 'error': None} · outbox 300
- Deposit: Paid (simulated) — Visa ···4242 (simulated). The business sees it in Payments and on the invoice.
- Job: job_q_q_mx7uqnlv_7yzdf3 · work order: {'token': 'kn2z53g2f6'}
- Invoice: {'number': 'INV-1484', 'invoiceId': 'inv_7490820d4371'} · after payment: {'balance': 0, 'status': 'paid'}
- Job profit row: {'jobNo': '700', 'revenue': {'source': 'invoice', 'invoices': ['INV-1484'], 'contract': 3354.12, 'changes': 0, 'charges': 0, 'credits': 0, 'net': 3354.12, 'salesTax': 243.17}, 'checks': ['PO-2085 (Demo Mills) has no vendor invoice yet: counted at the PO’s $823.69.', 'PO-2086 (Demo Supply Co.) has no vendor invoice yet: counted at the PO’s $92.16.', 'Installer pay not approved on payroll yet: counted at the work order’s figure.']}

### Persistence and reset

- {'beforeRestart': True, 'afterStopFile': True, 'afterRestart': True, 'reset': {'seedQuotes': 1200, 'quotesAfterReset': 1200, 'proofClientGone': True}, 'browserDroppedOldCopy': True}

## blueheron

### 18 months

| Month | Office calendar | Installs | Quotes | Invoices | Payments | POs | Payroll lines | Jobs done |
|---|---|---|---|---|---|---|---|---|
| 2025-07 | 238 | 45 | 97 | 34 | 53 | 108 | 34 | 37 |
| 2025-08 | 201 | 47 | 82 | 47 | 55 | 86 | 70 | 47 |
| 2025-09 | 160 | 38 | 58 | 36 | 45 | 34 | 69 | 35 |
| 2025-10 | 199 | 33 | 86 | 29 | 65 | 76 | 63 | 28 |
| 2025-11 | 212 | 31 | 93 | 33 | 61 | 81 | 62 | 31 |
| 2025-12 | 192 | 37 | 82 | 31 | 70 | 75 | 69 | 32 |
| 2026-01 | 209 | 46 | 80 | 39 | 70 | 90 | 77 | 42 |
| 2026-02 | 217 | 42 | 95 | 40 | 65 | 65 | 79 | 38 |
| 2026-03 | 220 | 36 | 94 | 32 | 58 | 74 | 64 | 34 |
| 2026-04 | 242 | 40 | 110 | 39 | 63 | 54 | 72 | 35 |
| 2026-05 | 233 | 33 | 111 | 31 | 68 | 121 | 62 | 30 |
| 2026-06 | 263 | 46 | 112 | 40 | 69 | 78 | 76 | 41 |
| 2026-07 | 229 | 44 | 100 | 35 | 68 | 103 | 70 | 39 |
| 2026-08 | 186 | 43 | 73 | 37 | 75 | 72 | 74 | 37 |
| 2026-09 | 205 | 37 | 91 | 41 | 75 | 84 | 90 | 39 |
| 2026-10 | 236 | 50 | 103 | 44 | 63 | 90 | 73 | 43 |
| 2026-11 | 204 | 44 | 91 | 40 | 79 | 83 | 80 | 40 |
| 2026-12 | 76 | 30 | 0 | 0 | 2 | 0 | 0 | 0 |

Coming up: {'INSTALLATION': 30, 'DELIVERY': 13, 'NETWORKING': 20, 'MEASUREMENT': 12, 'INTERNAL_TASK': 2, 'MEETING': 3}

### Figures that must agree

- Receivables: {'invoices': 630, 'mismatched': 0, 'examples': [], 'openFromInvoices': 532796.18, 'agingTotal': 532796.18}
- Job profit: {'jobs': 612, 'needsUpdate': 19} totals {'jobs': 612, 'revenue': 6393160.06, 'material': 2202518.13, 'vendorTax': 0, 'freight': 59794.41, 'installer': 1553615.41, 'commission': 466181.63, 'grossProfit': 2577232.11, 'net': 2111050.48, 'estimated': 0, 'withChecks': 0, 'grossMargin': 40.3, 'netMargin': 33, 'compared': {'jobs': 612, 'soldMargin': 40.6, 'actualMargin': 40.3}, 'needsUpdate': 19}
- Payroll: {'entries': 1184, 'unexplainedChanges': 0, 'checks': 446}
- Purchase orders: {'count': 1430, 'receivedWithoutBillBeforeThisMonth': 10}

### End to end

- Quick Quote: {'quoteId': 'q_mx7vqc2y_k8t3a2', 'quoteNo': 2649, 'total': 3890.2476363636365, 'clientId': 'c_mx7vqc0n_j5dijw', 'quickClient': 'c_mx7vqc0n_j5dijw'}
- Sent: {'token': 'v5nczv9hq4', 'link': 'http://127.0.0.1:4613/q/v5nczv9hq4', 'error': None} · outbox 300
- Deposit: Paid (simulated) — Visa ···4242 (simulated). The business sees it in Payments and on the invoice.
- Job: job_q_q_mx7vqc2y_k8t3a2 · work order: {'token': 'hb3sug6ny2'}
- Invoice: {'number': 'INV-1631', 'invoiceId': 'inv_f111ae0344c7'} · after payment: {'balance': 0, 'status': 'paid'}
- Job profit row: {'jobNo': '870', 'revenue': {'source': 'invoice', 'invoices': ['INV-1631'], 'contract': 3710.6, 'changes': 0, 'charges': 0, 'credits': 0, 'net': 3710.6, 'salesTax': 259.74}, 'checks': ['PO-2431 (Demo Mills) has no vendor invoice yet: counted at the PO’s $1103.86.', 'PO-2432 (Demo Supply Co.) has no vendor invoice yet: counted at the PO’s $86.40.', 'Installer pay not approved on payroll yet: counted at the work order’s figure.']}

### Persistence and reset

- {'beforeRestart': True, 'afterStopFile': True, 'afterRestart': True, 'reset': {'seedQuotes': 1648, 'quotesAfterReset': 1648, 'proofClientGone': True}, 'browserDroppedOldCopy': True}

## Business accounts (B2B) in the starting data

| Business | Account | Quotes | Jobs | POs | Invoices | Invoiced | Open balance |
|---|---|---|---|---|---|---|---|
| cedarline | Wake Custom Homes (fictional) | 73 | 36 | 78 | 35 | $731,883 | $94,434 |
| blueheron | Coastal Ridge Builders (fictional) | 118 | 60 | 121 | 58 | $1,375,710 | $238,280 |
| blueheron | Harborview Property Management (fictional) | 78 | 34 | 78 | 32 | $779,518 | $149,658 |
| blueheron | Seaside Medical Group (fictional) | 57 | 27 | 59 | 24 | $600,868 | $12,717 |
| blueheron | Tidewater Office Partners (fictional) | 37 | 19 | 35 | 19 | $305,080 | $0 |

Business accounts are invoiced on their terms (no deposit); their payments are recorded as checks/ACH in Receivables. The Innovation Network, territory and licensing are a separate commercial demo (simulated) and are not part of these businesses.

## Leakage scan

- {'ok': True, 'files': 12457, 'integrationLeftovers': []}
