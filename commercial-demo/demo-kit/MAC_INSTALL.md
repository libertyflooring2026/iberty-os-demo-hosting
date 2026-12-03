# Liberty OS event demo — read me first (Mac)

Everything in this folder is **fictional** and works **without internet**. Nothing here connects to Liberty Flooring Solutions' real app, data or accounts. Payments and messages are simulated.

## One-time setup (do this at home, before Sunday Nov 29, 6 PM ET)
1. **Install Node.js 22 LTS** from nodejs.org (the "LTS" button, macOS installer). Open Terminal and type `node --version`: it must say v22 or newer.
2. **Unzip** `LibertyOS-Demo-<date>.zip` onto the Desktop (double-click it). You get a folder `LibertyOS-Demo`.
3. **First launch:** right-click **`Start Liberty OS Demo.command`** → **Open** → **Open** (macOS asks once because the file was downloaded). After that, double-click works.
4. Double-click **`Check Event Readiness.command`**. Every line should show ✔ except "approved for showing" (see step 6).

## Starting and stopping
| To… | Double-click |
|---|---|
| Start the demo and the local website (opens the browser) | `Start Liberty OS Demo.command` |
| Also start the real Liberty OS preview (Oak & Stone, fictional) | `Start Real Liberty OS Preview.command` |
| Put the demo back to its starting state | `Reset Demo Data.command` (or the sidebar → Reset demo data) |
| Check the laptop is ready | `Check Event Readiness.command` |
| Stop everything | close the Terminal window (or press Ctrl+C in it) |

Addresses (all on this laptop only): demo **http://127.0.0.1:4600** · website **http://127.0.0.1:4700** · real-app preview **http://127.0.0.1:4601**.

## In the demo
- **▶ Guided demo** in the top bar walks the 12-step story (→ / ← keys). One-click switch between Retailer A, B, C, D and HQ.
- Scripts: `commercial-demo/demo-kit/DEMO_SCRIPT.md` (full 6–7 min and 2-min versions). Checklist: `commercial-demo/demo-kit/EVENT_CHECKLIST.md`.
- Fallback screenshots: `commercial-demo/demo-kit/screenshots/` (copy them to your phone too).

## The real Liberty OS preview — review before showing
It is the actual Liberty OS application, branded as the fictional Oak & Stone Flooring Co., with fictional people, prices, programs, scripts and terms. Before this package was made, every file was scanned for Liberty Flooring Solutions information and the scan was clean.
- Sign in: team code `demo-access-code` · choose **Dana Whitfield** · PIN **1234**.
- **It is not approved for showing until you review it.** Click through it at home. If you are comfortable showing it, open Terminal in the `commercial-demo` folder and run `node os/approval.js approve "<your name>"`, then type the sentence it asks for. The approval only covers this exact copy.
- If you are not comfortable, simply don't start it — the demo tells the same story.

## Website records
Applications typed into the laptop's copy of the website are real and are saved in `Documents/Liberty OS Recruitment (Local)/` — the demo reset never touches them. The website's terms and privacy notice are **drafts** awaiting legal review and say so on screen.

Problems? See `commercial-demo/demo-kit/TROUBLESHOOTING.md`.
