# Liberty OS operating-app demo — feature-parity checklist

Generated from `tests/realapp_proof.py` (results.json, 2026-12-03T18:21). Every screen and workflow of the operating app, its demo equivalent, the role that uses it and its status. Status comes from the walkthrough in all three businesses where the screen was opened; gaps are listed, never left out.

| Area | Screen / workflow | Role | In the demo | Status |
|---|---|---|---|---|
| Navigation | Home (dashboard, closed this month, commission, streaks, tasks) | everyone | Same screen, figures from the business’s own history | works locally |
| Navigation | Create New Client | everyone | Same form; sales tax county from the demo counties (Durham, Orange, Wake, Chatham, New Hanover, Brunswick, Pender, Onslow) | works locally |
| Navigation | Quick Quote (price first, attach the client after) | everyone | Same; proven end to end in every business | works locally |
| Navigation | Clients list and client folder (quotes, jobs, notes, files, payments) | everyone | Same | works locally |
| Navigation | Calendar (office calendar: measures, follow-ups, deliveries, installs, meetings) | everyone | 18 months of events (consultations, follow-ups, realtor visits, meetings, installs) plus a busy current week and the coming weeks; nobody double-booked | works locally |
| Quoting | Quote builder: Flooring, Rooms, Trim, Options, Pricing, Quote | everyone | Same engine; products and labor priced from each business’s fictional local catalog instead of the supplier connection | works locally |
| Quoting | Margins, owner approval under the floor, commission on the quote | owner / sales | Same rules (34% floor) | works locally |
| Quoting | Send quote by text / e-mail | sales | Real send flow; the message goes to the local Outbox, nothing is delivered | labelled simulation |
| Customer | Customer quote page: choose option, initial, sign | customer | Same page (/q/…) | works locally |
| Customer | Deposit payment by card | customer | Simulated pay page (marked SIMULATED); the app records it and turns the signed quote into a job by itself | labelled simulation |
| Customer | Invoice page and Pay button | customer | Same invoice page; Pay opens the simulated pay page; payment applied in Receivables | labelled simulation |
| Jobs | Jobs list, job scheduling, job status | everyone | Same | works locally |
| Jobs | Work orders published automatically for booked installs | office | Same (built from the signed quote) | works locally |
| Installer | Installer schedule page (phone) | installer | Same page, shown in a phone frame from the launcher; one per crew | works locally |
| Installer | Work order page: site details, rooms, materials, notes, arrive / leave / finished, photos | installer | Same page; photos in the history are synthetic and marked DEMO PHOTO | works locally |
| Purchasing | Orders (POs): made automatically from sold jobs, ordered, received, picked | office | Same; vendors are fictional | works locally |
| Purchasing | Vendor invoices (bills) on POs, bill paid | office | Same | works locally |
| Purchasing | Stock | office | Same | works locally |
| Purchasing | Sample Checkout (showroom samples) | everyone | Same screen; no sample history was generated | works locally |
| Purchasing | Materials Pricing | owner | Same screen over the fictional catalog | works locally |
| Money | Receivables: invoices, payments applied, balances, aging, reminders | owner / office | Same ledger; every balance reconciles (see proof) | works locally |
| Money | Payments list (card, check, ACH) | owner / office | Card payments are simulated; checks recorded by hand as in the app | works locally |
| Money | Vendor Spend Analysis (Tools → Admin) | owner | Same | works locally |
| Money | Accounts Payable (open vendor invoices; Tools → Admin) | owner | Same | works locally |
| Money | Job profit | owner | Same; revenue from invoices, costs from vendor bills, payroll and commission | works locally |
| Money | Closed Deals | everyone | Same | works locally |
| Money | Sales tax report | owner | Same, demo counties | works locally |
| Money | Customer financials | owner | Same | works locally |
| Money | Installs done, not paid | owner | Same | works locally |
| Money | Finance (Financial Command Center: bank accounts, card activity, statement uploads; authenticator sign-in) | owner | Not in the demo: it runs on its own secured web address with its own sign-in and bank connections; the button shows "Finance is not switched on yet" | GAP (known, identified): not set up in the offline demo |
| Money | Bank feeds | owner | Screen opens; no live bank connection in the demo | labelled simulation |
| People | Payroll: installer pay and commissions, approval, checks | owner (salespeople see their own) | Same; a year of approved pay periods and checks | works locally |
| People | 1099s | owner | Same screen; no tax IDs are stored in the demo | works locally |
| People | Installers (crews, insurance, links) | owner / office | Same | works locally |
| People | My Scorecard | everyone | Same | works locally |
| People | Team performance | owner | Same, from the year of history | works locally |
| People | Reports (quotes and jobs by period and salesperson) | owner | Same | works locally |
| People | Team usage | owner | Same | works locally |
| People | Users & permissions | owner | Same (fictional staff, PINs in the presenter guide) | works locally |
| People | View as another user | owner | Same | works locally |
| Outreach | Realtor Outreach (partners, strategies, today’s outreach, office visits, referrals) | everyone | Same screen; the app’s own outreach strategies and their step scripts; 18 months of outreach, office visits and referrals | works locally |
| Outreach | $100 Down Clients (Seller’s Solutions Program) | everyone | Same screen and program terms; program jobs listed automatically, listing checks, sold homes paid at closing | works locally |
| Outreach | Scripts: every client and realtor text, e-mail and call script (76 in the library) + outreach strategy step scripts | everyone | The app’s own library, as written in Liberty OS; the company name, people and contact details are the fictional retailer’s. Edits saved in production are not included (see Known limits) | works locally |
| Outreach | Notifications | everyone | Same | works locally |
| Outreach | Quotes Sent / Archived Quotes | everyone | Same | works locally |
| Outreach | Liberty AI | everyone | Answers from each business’s fictional consultant handbook (with sources) using the built-in offline answerer; no AI service is called | labelled simulation |
| Admin | Backups | owner | Screen opens; off-site backup is off in the demo | labelled simulation |
| Admin | Recover sent quotes / Fix client files | owner | Same | works locally |
| Admin | Speed check | everyone | Same | works locally |
| Admin | Outbox (simulated) | owner | Demo-only screen: every text/e-mail the app would have sent | labelled simulation |
| Hosted demo | QR presenter screen: code, new code, pause, lifetime, running demos, end-screen contact | presenter | Demo-only (os/gateway.js); checked by tests/test-gateway.js and tests/hosted_browser.py | works locally |
| Hosted demo | Private 3-hour session per visitor, own copy per company, switch company, demo bar, demo-ended screen | visitor | Demo-only; timer, isolation and expiry enforced on the server (tests/test-gateway.js) | works locally |
| Hosted demo | Sales goals: monthly goal per salesperson, team goal, pace on Home and Team performance | owner / sales | Same; goals set each month in the history; checked against the report by tests/data-check.js | works locally |
| Omitted | Supplier catalog connection (RollMaster): settings, diagnostics, sync, push client / quote, import | — | Removed (screens hidden, server routes return not_in_demo); pricing comes from the local catalog | omitted by design |
| Omitted | Jobber: import, sync, client links, Jobber page | — | Removed (page deleted, routes return not_in_demo) | omitted by design |
| Omitted | Import customers (from the old system) / legacy receivables import | — | Removed: it only imported Jobber/RollMaster records | omitted by design |

Also opened in the walkthrough: Archived Quotes (oakstone works locally, cedarline works locally, blueheron works locally), Admin (oakstone works locally, cedarline works locally, blueheron works locally), Management (oakstone works locally, cedarline works locally, blueheron works locally), Fix client files (oakstone works locally, cedarline works locally, blueheron works locally)

## What each role sees in Tools

- **oakstone**: owner → 22 of the 22 Tools entries (Realtor Outreach, $100 Down Clients, Sample Checkout, Installers, Quotes Sent, Archived Quotes, Materials Pricing, Jobs, Closed Deals, Orders (POs), Stock, Payroll, Payments, Notifications, Scripts, Speed check, My Scorecard, Vendor Spend Analysis, Accounts Payable, Receivables, Admin, Management); office → 20 of the 22 Tools entries (Realtor Outreach, $100 Down Clients, Sample Checkout, Quotes Sent, Materials Pricing, Jobs, Notifications, Scripts, My Scorecard, Admin, Installers, Archived Quotes, Closed Deals, Orders (POs), Stock, Payroll, Payments, Vendor Spend Analysis, Accounts Payable, Receivables); sales → 17 of the 22 Tools entries (Realtor Outreach, $100 Down Clients, Sample Checkout, Quotes Sent, Materials Pricing, Jobs, Notifications, Scripts, My Scorecard, Admin, Installers, Archived Quotes, Closed Deals, Orders (POs), Stock, Payroll, Payments)
- **cedarline**: owner → 22 of the 22 Tools entries (Realtor Outreach, $100 Down Clients, Sample Checkout, Installers, Quotes Sent, Archived Quotes, Materials Pricing, Jobs, Closed Deals, Orders (POs), Stock, Payroll, Payments, Notifications, Scripts, Speed check, My Scorecard, Vendor Spend Analysis, Accounts Payable, Receivables, Admin, Management); office → 20 of the 22 Tools entries (Realtor Outreach, $100 Down Clients, Sample Checkout, Quotes Sent, Materials Pricing, Jobs, Notifications, Scripts, My Scorecard, Admin, Installers, Archived Quotes, Closed Deals, Orders (POs), Stock, Payroll, Payments, Vendor Spend Analysis, Accounts Payable, Receivables); sales → 17 of the 22 Tools entries (Realtor Outreach, $100 Down Clients, Sample Checkout, Quotes Sent, Materials Pricing, Jobs, Notifications, Scripts, My Scorecard, Admin, Installers, Archived Quotes, Closed Deals, Orders (POs), Stock, Payroll, Payments)
- **blueheron**: owner → 22 of the 22 Tools entries (Realtor Outreach, $100 Down Clients, Sample Checkout, Installers, Quotes Sent, Archived Quotes, Materials Pricing, Jobs, Closed Deals, Orders (POs), Stock, Payroll, Payments, Notifications, Scripts, Speed check, My Scorecard, Vendor Spend Analysis, Accounts Payable, Receivables, Admin, Management); office → 20 of the 22 Tools entries (Realtor Outreach, $100 Down Clients, Sample Checkout, Quotes Sent, Materials Pricing, Jobs, Notifications, Scripts, My Scorecard, Admin, Installers, Archived Quotes, Closed Deals, Orders (POs), Stock, Payroll, Payments, Vendor Spend Analysis, Accounts Payable, Receivables); sales → 17 of the 22 Tools entries (Realtor Outreach, $100 Down Clients, Sample Checkout, Quotes Sent, Materials Pricing, Jobs, Notifications, Scripts, My Scorecard, Admin, Installers, Archived Quotes, Closed Deals, Orders (POs), Stock, Payroll, Payments)
