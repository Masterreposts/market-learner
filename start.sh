#!/bin/sh
set -e
export SIGNER_HOST=0.0.0.0
cd /app
if command -v dbus-daemon >/dev/null 2>&1; then
  mkdir -p /run/dbus
  dbus-daemon --system --fork 2>/dev/null || true
  export DBUS_SYSTEM_BUS_ADDRESS=unix:path=/run/dbus/system_bus_socket
  dbus-daemon --session --address=unix:path=/run/dbus/session_bus_socket --fork 2>/dev/null || true
  export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/dbus/session_bus_socket
fi
python3 signer.py &
SIGNER_PID=$!
for i in $(seq 1 30); do
  if curl -s http://127.0.0.1:8787/health >/dev/null 2>&1; then break; fi
  sleep 1
done
mkdir -p /data/chrome-profile
# Keep the trading bot alive: restart Chromium if it ever exits, so trading continues
# even when no one is watching. The signer keeps running in the background.
while true; do
  chromium --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage \
    --user-data-dir=/data/chrome-profile \
    --window-size=1280,800 \
    http://127.0.0.1:8787/board.html
  echo "chromium exited, restarting in 5s..." >&2
  sleep 5
done