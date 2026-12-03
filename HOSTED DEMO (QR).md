# Liberty OS hosted demo: QR code, private 3-hour sessions

Visitors scan a QR code on the presenter's screen. They pick a company size and get their own private copy of the
**real Liberty OS app** for 3 hours. They need no account. Every business, person and number in it is fictional. Texts, e-mails,
calls and payments are simulated, and nothing leaves the server.

This is a separate demo service. It never touches the Liberty Flooring Solutions production app, its data, its
settings or its Render service.

## How it works

```
phone ──HTTPS──► gateway (os/gateway.js, one public port)
                   ├─ /presenter         QR code + invitation code (presenter key)
                   ├─ /join/<code>       pick a company → private session (cookie, signed)
                   └─ everything else ──► that visitor's own app process (127.0.0.1 only)
                                            data: data/hosted/sessions/<session>/<company>/data
```

- **Three companies:**
  - Oak & Stone Flooring Co. (about $1M a year)
  - Cedarline Floors & Design ($3M)
  - Blue Heron Flooring Group ($5M)

  Each has 18 months of history made by driving the real app. The app copies are built by `os/multi.js` from the current
  `liberty backend 2.0/`, and the source folder is never edited.
- **Per-visitor copy.** The first time a visitor opens a company, that company's starting data is copied for them, and its
  dates are moved so the history ends on the visitor's own day (see Known limits). Their changes stay in that copy until their
  session ends. Switching company opens a second private copy. It does not add time.
- **Server-side clock.** A session ends 3 hours after it started. Refreshing, reopening the link, scanning
  again or switching company never restarts or extends it. After the end, every page shows the "demo ended" screen
  (with the contact details set on the presenter screen), and every API call gets HTTP 410. The session's data is then
  deleted.
- **Invitation codes.** A code only starts sessions. It expires after its lifetime (10 min to 4 h, default 30 min).
  The presenter can replace it ("New code") or stop new demos ("Pause"). By default a new code is made automatically
  when one expires, so a photographed QR stops working after its window. Running sessions are not affected.
- **Isolation.** The gateway sends each request only to the process of the session named in the visitor's signed
  cookie. The app processes listen on 127.0.0.1 and cannot be reached directly. The gateway's cookies are removed
  before requests reach the app. Presenter controls need the presenter key (separate signed cookie, SameSite=Strict, custom
  header on every action).
- **No outside effects.** Each app process runs with the same clean environment as the offline demo:
  - nothing is inherited from the shell;
  - every integration is in mock mode (Google, AI, Payrilla, Plaid, Twilio, Resend, Jobber, QuickBooks, S3);
  - background jobs are off;
  - `os/block-egress.js` refuses every outbound connection.

  Texts and e-mails go to the simulated Outbox, and card payments go to a simulated payment page.
- **Capacity and waiting line.** At most `DEMO_MAX_ACTIVE` visitors use the demo at the same time (a visitor counts
  while their phone has made a request in the last `DEMO_ACTIVE_MINUTES`). A new visitor beyond that sees **"You're in
  line"** with their place number. Their demo starts automatically when a place frees, first come, first served, and
  their 3 hours start only then. Visitors already in a demo are never turned away.
  App copies stay within `DEMO_MEMORY_MB` (default: 80% of the container's memory limit). Idle copies are stopped
  first. Their data stays on disk, and they restart in a few seconds when used again.
- **Innovation Network.** Next to the three companies, the choice screen and the demo bar offer the **Innovation Network**
  demo (`server.js`: fictional retailers A–D, reciprocal territory protection, shared innovations, Retailer Community,
  Headquarters). Each visitor gets a private copy under the same clock, with outbound connections blocked. About 90 MB.
  Its application buttons are hidden unless `DEMO_PUBLIC_SITE_URL` points to the published Liberty OS website.
- **Opening the link again** shows "Your demo is still running" with the time left, a Continue button and the choice of
  company or network. It never starts a second demo or adds time.
- **First screen.** After the sign-up, a new demo opens on the Liberty OS overview (the Innovation Network demo's public
  page, public edition): Liberty emblem with "Liberty OS", the $14,995 perpetual license, automatic manufacturer B2B price
  lists, and **Try Liberty OS yourself** with the three companies and the network. The public edition (`DEMO_HOSTED=1`)
  offers no free evaluation anywhere: every fictional retailer owns a perpetual license, memberships are paid (Retailer D
  cancelled its own), and the founding profile is left out. The laptop demo is unchanged.
- **Sign-up first.** A new visitor fills in name, business, e-mail and phone before picking a company (checked on the
  server; nobody starts a demo without it; asked once per phone). Sign-ups are saved in `DEMO_LEADS_DIR` (on Render: the
  1 GB disk `demo-signups` at `/srv/signups`, kept across restarts and deploys), file mode 600, never logged and never
  passed to the app copies. The presenter screen lists the newest 25 with who is in each running demo, and **Download all
  (spreadsheet)** gives every sign-up as CSV. The container starts as root only to give that disk to the `node` user
  (`os/hosted-entry.js`), then runs as `node`.
- **"Demo ended" screen.** Heading, message (multi-line; each line is its own paragraph), name, company, phone, e-mail and
  website are set on the presenter screen and saved in `DEMO_LEADS_DIR/contact.json` (the Render disk), so they survive
  restarts and deploys. Until the first save, `DEMO_CONTACT_JSON` is used. An empty field is not shown.
- **Sign-up alerts (optional)**, sent by the gateway only. E-mail (Resend): `RESEND_API_KEY`, `DEMO_LEAD_EMAIL_TO`,
  `DEMO_LEAD_EMAIL_FROM` (an address on a domain verified in Resend). Text (Twilio): `TWILIO_ACCOUNT_SID`,
  `TWILIO_AUTH_TOKEN`, `TWILIO_FROM`, `DEMO_LEAD_SMS_TO`. Use keys made for this demo, not the production app's. The
  presenter screen shows whether each is on. A failed alert never blocks the visitor.
- **Texting a demo.** The presenter screen has **Text this demo** (the phone's share menu, else a text message) and
  **Copy link**. Code lifetimes go up to 1, 3 or 7 days for links sent to people who open them later; changing the
  lifetime also changes the current code's end. "New code" or "Pause" stops a sent link from starting demos.
- **Measured memory** (Dec 3, `tests/capacity.js`, real phone traffic replayed): one app copy per visitor uses about
  330–380 MB for Oak & Stone, 580–900 MB for Cedarline and 740–850 MB for Blue Heron, plus about 100 MB for the
  gateway. With 8 visitors at once on 2 CPUs, requests took 15 ms (median), under 1 s (95%) and 4 s at most. A demo
  opened in 2–5 s. The app page is sent compressed (about 1 MB). The first data load is about 1.5 MB for the largest company.
## Run it

**On a Mac at an event (phones on the same Wi-Fi):** double-click **Start QR Demo for Phones on this Wi-Fi.command**
in the package. The presenter screen opens already signed in. Put it on the big screen, and phones scan it.

**From the repository (any computer with Node 22):**

```bash
cd commercial-demo
# app copies (real scripts, outreach strategies and Seller's Solutions Program kept; people/company/contacts replaced)
DEMO_KEEP_CONTENT=1 LIBERTY_OS_SRC="../liberty backend 2.0" node os/multi.js oakstone --no-seed   # same for cedarline, blueheron
# starting data: copy data/biz-seed/<key>/ from the package (or make it: os/seed/robot.py, os/seed/snapshot.js)
DEMO_PRESENTER_KEY='choose-a-long-key' node os/gateway.js
# → http://127.0.0.1:8080/presenter
```

**Hosted: the simplest option is a new Render web service.** Render gives it an `https://<name>.onrender.com`
address with its own certificate. Jimmy chose plan `2c-8g` on Dec 3; the package is in the private repo `libertyflooring2026/iberty-os-demo-hosting`, and Jimmy creates the service.

| Render plan | Price | Visitors at the same time (`DEMO_MAX_ACTIVE`) | `DEMO_MEMORY_MB` |
|---|---|---|---|
| `2c-4g` (2 CPU, 4 GB) | $85 / month | 4 (tested: 7 arrived, 3 waited about 2 min, peak 2.9 GB) | 3300 |
| **`2c-8g` (2 CPU, 8 GB), recommended** | **$135 / month** | **8 (tested: 8 at once, peak 4.9 GB, 95% of requests under 1 s)** | **6800** |
| `4c-16g` (4 CPU, 16 GB) | $225 / month | about 18 (estimated from the same measurements, not tested) | 13500 |

Notes on the plans:
- Prices are Render's list prices as of Dec 3, 2026 (render.com/pricing), billed per second while the service exists.
  They are added to the workspace plan (Hobby $0, Pro $25 per user per month).
- Bandwidth is small: about 3 MB per visit. Hobby includes 5 GB a month and Pro 25 GB; after that it costs $0.15 per GB.
- "At the same time" means visitors actively using the demo. Visitors beyond that wait in line. Each session lasts 3 hours,
  but most visitors use it for minutes, so one place serves many visitors over an event.
- Every number in the table comes from the measurements above. Watch the presenter screen ("in use", "waiting", memory)
  during the first event.

Exact steps (about 20 minutes, done by someone with the Render and GitHub accounts):
1. **Make a private repository.** In GitHub, create a new private repository, for example `libertyflooring2026/liberty-os-demo-hosting`.
   Do not use `liberty-backend`.
2. **Push the package to it.** Unzip `LibertyOS-RealApp-Demo-<date>.zip`, then inside the `LibertyOS-RealApp-Demo` folder:
   ```bash
   cp commercial-demo/hosted/render.yaml render.yaml
   git init && git add . && git commit -m "Liberty OS hosted demo" && git branch -M main
   git remote add origin git@github.com:libertyflooring2026/liberty-os-demo-hosting.git && git push -u origin main
   ```
   The package is about 190 MB, about 6,600 files, and no file over 20 MB.
3. **Create the service.** In Render: **New → Blueprint → choose that repository → Apply**. This creates one web service,
   `liberty-os-demo`, on plan `2c-8g` with 8 visitors at once (edit `plan`, `DEMO_MAX_ACTIVE` and `DEMO_MEMORY_MB` in
   `render.yaml` first for another size from the table).
   - It asks for `DEMO_CONTACT_JSON`, the end-screen contact, for example
     `{"heading":"Thanks for trying Liberty OS","name":"Jimmy","company":"Liberty OS","phone":"…","email":"…","website":"…"}`.
     It can also be left empty and set on the presenter screen.
   - It does **not** touch the production `liberty-backend` service, its disk or its settings.
4. **Wait for the first deploy.** It takes about 3–5 minutes (it builds the container; no npm install). The address is
   `https://liberty-os-demo.onrender.com`, or `-xxxx` if the name is taken.
5. **Get the presenter key.** In Render, open **liberty-os-demo → Environment** and copy `DEMO_PRESENTER_KEY`.
   - Open `https://<address>/presenter` and paste the key, or bookmark `https://<address>/presenter#key=<key>` on
     the presenting device only.
6. **Test before the event.** Scan the QR code with a phone, open each company, and check that "Demo ended" shows
   your contact details. Use the presenter's **End** button to end the test demo.
7. **Pause or stop.** Turn off the code on the presenter screen to pause new demos. To stop paying, suspend or delete the
   `liberty-os-demo` service in Render (billing stops; the repository stays).

Notes:
- **Deploys.** Automatic deploys are off (`autoDeployTrigger: off`). A deploy or restart ends running demos, because
  sessions live in the container. Deploy between events.
- **Custom address.** To use something like `demo.libertyos.com` instead, add it under the service's **Settings → Custom Domains**
  (Render issues the certificate) and set `DEMO_PUBLIC_URL` to it.
- **Other hosts.** Any host that runs a Docker container behind HTTPS works with the same image:
  `docker build -f commercial-demo/hosted/Dockerfile -t liberty-os-demo .`. Set `PORT`, `DEMO_PUBLIC_URL`,
  `DEMO_PRESENTER_KEY`, `DEMO_MAX_ACTIVE` and `DEMO_MEMORY_MB`.

## Settings (environment)

| Variable | Default | Meaning |
|---|---|---|
| `DEMO_PUBLIC_URL` | `RENDER_EXTERNAL_URL` on Render, else the address the browser used | Base of the QR link; `https://…` turns on secure cookies |
| `DEMO_PRESENTER_KEY` | made once, saved in `data/hosted/presenter-key.txt` | Presenter screen key |
| `DEMO_SESSION_HOURS` | 3 | Length of a visitor's demo |
| `DEMO_INVITE_MINUTES` | 30 | Code lifetime (the presenter can change it: 10 minutes to 7 days) |
| `DEMO_MAX_ACTIVE` / `DEMO_ACTIVE_MINUTES` | = `DEMO_MAX_PROCS` / 10 | Visitors using the demo at the same time; beyond it, the waiting line |
| `DEMO_MEMORY_MB` | 80% of the container's memory limit | Memory the app copies may use |
| `DEMO_MAX_SESSIONS` / `DEMO_MAX_PROCS` / `DEMO_IDLE_MINUTES` | 40 / 8 / 15 | Sessions alive at once / app copies running at once / idle minutes before a copy is stopped |
| `PORT` (or `DEMO_GATEWAY_PORT`) / `DEMO_GATEWAY_HOST` | 8080 / 127.0.0.1 | Where the gateway listens (`0.0.0.0` in a container) |
| `DEMO_TRUST_PROXY` | off | `1` = read the visitor address and https from the reverse proxy headers |
| `DEMO_STARTS_PER_IP` | 30 | New demos per visitor address per 10 minutes (phones on one cell carrier can share an address) |
| `DEMO_PUBLIC_SITE_URL` | none | Liberty OS website for the Innovation Network demo's application buttons (hidden when unset) |
| `DEMO_CONTACT_JSON` | generic text | End-screen contact `{heading,message,name,company,phone,email,website}` (also editable on the presenter screen) |

## Presenter screen

The presenter screen is phone-sized and works on a laptop too. It shows:
- the QR code and the code in large type, with how long the code stays valid;
- **New code** and **Pause new demos**;
- the code lifetime and automatic renewal settings;
- the list of running demos, with start time, time left and companies opened, and an **End** button for each (its data is deleted);
- the contact details shown on the "demo ended" screen.

## Visitor's demo bar

Every app page gets a small "Demo · 2:41 left" button in the bottom-left corner. It opens:
- **Sign in as** any fictional person of the company (owner, office, salespeople);
- each install crew's phone view;
- the simulated Outbox;
- **Switch company**.

## Checks

```bash
DEMO_DATA_DIR=<copies> DEMO_SEED_DIR=<starting data> TEST_BIZ2=cedarline node tests/test-gateway.js   # server rules, waiting line (52 checks)
DEMO_DATA_DIR=<copies> node tests/capacity.js --rec oakstone=<recording> --visitors 8   # simultaneous visitors
DEMO_DATA_DIR=<copies> DEMO_SEED_DIR=<starting data> python3 tests/hosted_browser.py    # phones: QR → demo → switch → end
DEMO_DATA_DIR=<copies> DEMO_SEED_DIR=<starting data> node tests/data-check.js           # 18 months, revenue = reports, calendar
```

## Known limits

- **Dates.** The starting data is made "as of" a Monday at 7:00. Each session moves it by whole weeks plus business
  days, so the history ends on the visitor's own weekday at 7:00: weekday work stays on weekdays and weekend entries keep
  their weekend. The visitor's day itself starts empty, as a real morning does. Day counts across weekends
  (for example "sent 11 days ago") can differ by a day or two from the original data.
- **Customer links on other devices.** A customer quote or invoice link opened on another device has no session, so it shows the "scan
  the QR code" page. Opened on the visitor's own phone, it works.
- **Clearing cookies.** A visitor who clears cookies can start a new demo with a valid code. The code's expiry and the presenter's controls limit this.
- **Scripts and strategies.** They are Jimmy's saved versions, exported read-only from production on Dec 3, 2026, cleaned
  (company, town, area, people and contacts become the retailer's) and saved in each company by its owner on
  Sep 29, 2026 (demo time). Later edits in production need a new export.
- **Restarts.** A restart or deploy ends running demos (sessions live in the container).