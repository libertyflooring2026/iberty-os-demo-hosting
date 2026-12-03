#!/bin/bash
# Double-click: starts the three demo businesses (the real Liberty OS, offline, fictional data) and opens the launcher.
cd "$(dirname "$0")/commercial-demo" || exit 1
if ! command -v node >/dev/null 2>&1; then echo "Node.js is not installed. Install Node 22 LTS from https://nodejs.org, then double-click this file again."; read -r -p "Press Enter to close…" _; exit 1; fi
exec node os/demo.js
