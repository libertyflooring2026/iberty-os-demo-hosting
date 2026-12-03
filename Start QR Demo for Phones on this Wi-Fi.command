#!/bin/bash
# Double-click: the hosted demo on this Mac. Phones on the same Wi-Fi scan the QR code on the presenter screen.
cd "$(dirname "$0")/commercial-demo" || exit 1
if ! command -v node >/dev/null 2>&1; then echo "Node.js is not installed. Install Node 22 LTS from https://nodejs.org, then double-click this file again."; read -r -p "Press Enter to close…" _; exit 1; fi
IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || echo 127.0.0.1)
export DEMO_GATEWAY_HOST=0.0.0.0 DEMO_GATEWAY_PORT=8080 DEMO_PUBLIC_URL="http://$IP:8080"
(sleep 3; open "http://127.0.0.1:8080/presenter#key=$(cat data/hosted/presenter-key.txt 2>/dev/null)") &
exec node os/gateway.js
