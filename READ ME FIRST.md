# Liberty OS — operating-app demo · presenter guide

**Internal. Fictional businesses, people, products and prices.** Not for external presentation until Jimmy has reviewed it and recorded his approval (`node os/approval.js demo-approve "Jimmy"` in the `commercial-demo` folder; the launcher shows the status).

## Start

1. Install Node 22 LTS from nodejs.org (once).
2. Unzip the package, double-click **Start Liberty OS Demo.command**. The launcher opens at http://127.0.0.1:4610.
   (First time on a Mac: right-click the file → Open → Open, because it was downloaded.)
3. Pick a business, then a role. Each role opens in its own tab, already signed in.
4. To start over: **Reset Demo Data and Start.command**, or the Reset button under each business on the launcher. Changes you make during the demo stay until you reset.

Everything runs on the laptop with no internet. Texts and e-mails go to each business’s **Outbox (simulated)**; card payments use a page marked **SIMULATED**. The supplier-catalog and Jobber connections of the real app are not in this demo; prices come from each business’s own fictional catalog.

Every date in the demo moves to the current week when it starts, so "today" below means the day you run it.

**Phones (QR demo):** double-click **Start QR Demo for Phones on this Wi-Fi.command**. The presenter screen opens with a QR code; phones on the same Wi-Fi scan it, pick a company size and get their own private 3-hour demo (see **HOSTED DEMO (QR).md**).

---

## Oak & Stone Flooring Co.

About $1M a year · one showroom, owner-led, residential · Durham, NC · history from 2025-06 to today: 654 clients, 587 quotes, 255 signed, 244 installs done, 244 invoices, 553 purchase orders

| Role | Sign in as (launcher button) | PIN |
|---|---|---|
| Owner / manager | Dana Whitfield — Owner | 1234 |
| Office | Morgan Ellison — Office & scheduling | 4567 |
| Sales | Avery Calloway — Flooring consultant | 2345 |
| Sales | Jordan Prescott — Flooring consultant (part-time) | 3456 |
| Installer (phone) | Ashby Install Crew, Thornbury Flooring, Kincaid Tile & Stone | — (their own link) |

**Records to open:**

- Next install: **Install · Tessa Hamby** — today, crew Thornbury Flooring (713 Test Meadow Ln, Hillsborough, NC 27278). Installer view: launcher → 📱 Thornbury Flooring → the job → work order.
- Installs booked in the coming weeks: 10 (Calendar → week/month view).
- Next measure: **Measure · Silas Vick** — today.
- Open quote waiting on the customer: **#1587 Tariq Keziah** ($13,360) — Tools → Quotes Sent.
- Finished and paid: **Job #427 Lionel Beasley** — Management → Job profit shows revenue, materials (vendor bills), installer pay and commission.
- Lost quotes with reasons: 302 (Management → Team performance / Reports).
- Receivables (Tools → Receivables): open balances and the aging, including a few late payers.
- Payroll: 18 months of pay periods, approved installer pay and commissions, checks logged.

**Path to show (about 6 minutes):** Quick Quote → add rooms → save the client from it → Send (it lands in the Outbox) → open the customer link from the Outbox, sign, pay the 50% deposit (simulated) → the app makes the job and its POs by itself → Calendar: book the install with a crew → the work order appears on the crew’s phone page → after the install: invoice from Receivables → pay it on the invoice page (simulated) → Receivables and Job profit update.

---

## Cedarline Floors & Design

About $3M a year · two showrooms, shared office, five crews · Raleigh, NC · history from 2025-06 to today: 1246 clients, 1196 quotes, 495 signed, 479 installs done, 479 invoices, 1075 purchase orders

| Role | Sign in as (launcher button) | PIN |
|---|---|---|
| Owner / manager | Grace Holloway — Owner | 1234 |
| Office | Priya Raman — Office manager (both locations) | 2345 |
| Office | Tomas Reyes — Install coordinator | 6789 |
| Sales | Elliot Hayes — Design consultant · Raleigh | 3456 |
| Sales | Camila Ortiz — Design consultant · Cary | 4567 |
| Sales | Nate Brooks — Design consultant · both | 5678 |
| Sales | Sofia Lindqvist — Design consultant · Raleigh | 7890 |
| Installer (phone) | Hartwell Install Co., Linden Hardwood Crew, Riverbend Carpet Crew, Stonegate Tile Works, Maplewood Flooring Team | — (their own link) |

**Records to open:**

- Next install: **Install · Miles Beasley** — today, crew Maplewood Flooring Team (8058 Invented Hill Ct, Holly Springs, NC 27540). Installer view: launcher → 📱 Maplewood Flooring Team → the job → work order.
- Installs booked in the coming weeks: 14 (Calendar → week/month view).
- Next measure: **Measure · Maeve Rascoe** — today.
- Open quote waiting on the customer: **#2196 Jonah Pegram** ($1,585) — Tools → Quotes Sent.
- Finished and paid: **Job #653 Olga Pegram** — Management → Job profit shows revenue, materials (vendor bills), installer pay and commission.
- Multi-phase commercial job: **Job #208 Wake Custom Homes (fictional) (Ruby Vick)** (2 install phases on the calendar).
- Business accounts: Wake Custom Homes (fictional) — each with its own jobs, invoices and terms (Clients → search the company).
- Lost quotes with reasons: 664 (Management → Team performance / Reports).
- Receivables (Tools → Receivables): open balances and the aging, including a few late payers.
- Payroll: 18 months of pay periods, approved installer pay and commissions, checks logged.

**Path to show (about 6 minutes):** Quick Quote → add rooms → save the client from it → Send (it lands in the Outbox) → open the customer link from the Outbox, sign, pay the 50% deposit (simulated) → the app makes the job and its POs by itself → Calendar: book the install with a crew → the work order appears on the crew’s phone page → after the install: invoice from Receivables → pay it on the invoice page (simulated) → Receivables and Job profit update.

---

## Blue Heron Flooring Group

About $5M a year · two showrooms + builder/commercial desk, eight crews · Wilmington, NC · history from 2025-06 to today: 1484 clients, 1643 quotes, 669 signed, 632 installs done, 626 invoices, 1420 purchase orders

| Role | Sign in as (launcher button) | PIN |
|---|---|---|
| Owner / manager | Marcus Reid — Owner | 1234 |
| Office | Hannah Cole — General manager | 2345 |
| Office | Ruth Okafor — Project coordinator | 8901 |
| Office | Ben Castellano — Accounts & receivables | 9012 |
| Sales | Devin Park — Flooring consultant · Wilmington | 3456 |
| Sales | Lena Fischer — Builder & commercial accounts | 4567 |
| Sales | Aiden Marsh — Flooring consultant · Leland | 5679 |
| Sales | Tess Navarro — Flooring consultant · Wilmington | 6780 |
| Sales | Omar Haddad — Flooring consultant · Leland | 7891 |
| Sales | June Pemberton — Design consultant | 8902 |
| Installer (phone) | Atlantic Install Crew, Cape Fear Install Group, Delta Tile Subcontractors, Seabrook Hardwood Co., Marsh Point Flooring, Harbor Carpet Crew, Tideline Tile & Stone, Coastline Commercial Crew | — (their own link) |

**Records to open:**

- Next install: **Install · Seaside Medical Group · Building C · Tile · Phase 2 of 2** — today, crew Delta Tile Subcontractors (4274 Imaginary Birch St, Leland, NC 28451). Installer view: launcher → 📱 Delta Tile Subcontractors → the job → work order.
- Installs booked in the coming weeks: 33 (Calendar → week/month view).
- Next measure: **Measure · Ingrid Joyner** — today.
- Open quote waiting on the customer: **#2643 Leah Harrelson** ($6,017) — Tools → Quotes Sent.
- Finished and paid: **Job #804 Lena Sechrest** — Management → Job profit shows revenue, materials (vendor bills), installer pay and commission.
- Multi-phase commercial job: **Job #202 Coastal Ridge Builders (fictional) (Rafael Isley)** (2 install phases on the calendar).
- Business accounts: Coastal Ridge Builders (fictional), Harborview Property Management (fictional), Seaside Medical Group (fictional), Tidewater Office Partners (fictional) — each with its own jobs, invoices and terms (Clients → search the company).
- Lost quotes with reasons: 916 (Management → Team performance / Reports).
- Receivables (Tools → Receivables): open balances and the aging, including a few late payers.
- Payroll: 18 months of pay periods, approved installer pay and commissions, checks logged.

**Path to show (about 6 minutes):** Quick Quote → add rooms → save the client from it → Send (it lands in the Outbox) → open the customer link from the Outbox, sign, pay the 50% deposit (simulated) → the app makes the job and its POs by itself → Calendar: book the install with a crew → the work order appears on the crew’s phone page → after the install: invoice from Receivables → pay it on the invoice page (simulated) → Receivables and Job profit update.

---

## If something goes wrong

- A page looks stale after a reset: reload it (the app drops its saved copies after a reset).
- A business shows "stopped" on the launcher: close the Terminal window and double-click Start again.
- Port in use: another copy is running; close other Terminal windows.
- Fallback: the screenshots in `commercial-demo/demo-kit/screenshots/real-app/` were taken from this exact build.

