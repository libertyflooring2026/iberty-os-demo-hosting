# Troubleshooting — Liberty OS event demo

**At the event, don't troubleshoot in front of people.** Say "let me show you the screens" and open `demo-kit/screenshots/` (01–12 follow the guided demo). Fix it between conversations.

| What you see | Why | What to do |
|---|---|---|
| "Node.js is not installed" when double-clicking a launcher | Node is missing | Install Node 22 LTS from nodejs.org (needs internet — do it at home), then double-click again |
| macOS: "cannot be opened because it is from an unidentified developer" | The file came in a download | Right-click the `.command` file → **Open** → **Open**. Only needed once per file |
| Terminal opens and closes immediately | The folder was moved while open, or the zip wasn't fully unzipped | Unzip again onto the Desktop; open the `LibertyOS-Demo` folder; double-click the launcher |
| "✘ Demo did not start" or the browser shows "can't connect" | Something else is using port 4600, or an old copy is still running | Close every Terminal window, wait 5 seconds, double-click the launcher again. Still stuck: restart the Mac |
| "Port … in use" in the readiness check | The demo is already running (fine) or another program uses it | If the demo is already running, ignore it. Otherwise close other Terminal windows / restart |
| Browser opened the wrong page or a blank page | Old tab / cache | Go to http://127.0.0.1:4600 and press **Cmd+Shift+R** |
| The demo looks "used" (posts, credits from someone's clicks) | Someone clicked around | Sidebar → **Reset demo data**, or double-click `Reset Demo Data.command` |
| "✘ Real Liberty OS preview NOT started — Confidentiality scan …" | The safety scan found something it must not show; the preview is blocked on purpose | Don't show the preview. Use the demo. Tell Claude Code which message appeared |
| Readiness check: "approved for showing — NOT approved" | You haven't reviewed/approved this copy, or the copy changed | Review it at home; approve with `node os/approval.js approve "<your name>"` — or don't show it |
| Real-app preview asks for a team code / PIN | Normal sign-in | Team code `demo-access-code`, pick **Dana Whitfield**, PIN **1234** |
| Real-app preview says "Too many requests" | Very fast clicking for a minute | Wait 60 seconds |
| Website form says "Please reload the page" | The form was open very long, or submitted within 3 seconds | Reload the page and submit again |
| Website form says the terms changed | A newer version of the draft terms is on the server | Reload, re-tick both boxes, submit |
| Wi-Fi at the venue is bad | Nothing needs it | Turn Wi-Fi **off**; everything keeps working |
| Laptop battery dies | — | Phone: open the screenshots album; use the 2-minute script; collect contacts on paper |

## Never at the event
- Don't open Liberty Flooring Solutions' **real** app on the demo laptop or a shared screen (real customers and costs).
- Don't present the website's terms as final: they are drafts awaiting legal review.
- Don't discuss or invite talk about prices, wages, bids or splitting markets with competing retailers.

## Getting help afterwards
Note the exact message and the time, then ask Claude Code with: "Liberty OS demo problem: <message>". The demo's own data is in `commercial-demo/data/` (fictional); the website's records are in `Documents/Liberty OS Recruitment (Local)/` (real — never delete them).
