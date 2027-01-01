#!/bin/bash
# Usage: start-browser.sh [2]   "2" is the second account's browser, which has its own login.
set -e

PROFILE_DIR=/app/chrome-data
RAW_URLS="${BRIDGE_URLS:-https://vertexaisearch.cloud.google/}"
if [ "$1" = "2" ]; then
    # Inside the first profile's folder, so one volume keeps both logins.
    PROFILE_DIR=/app/chrome-data/account-2
    RAW_URLS="$BRIDGE_URLS_2"
    if [ -z "${RAW_URLS// /}" ]; then
        echo "[start-browser] BRIDGE_URLS_2 is empty: no second browser"
        exec sleep infinity
    fi
fi

BRIDGE_PORT="${PORT:-8765}"

echo "[start-browser] waiting for Xvfb display :99..."
for i in {1..30}; do
    [ -e /tmp/.X11-unix/X99 ] && { echo "[start-browser] display ready"; break; }
    sleep 0.5
done

echo "[start-browser] waiting for Gemini Bridge on 127.0.0.1:${BRIDGE_PORT}..."
for i in {1..30}; do
    if curl -sf "http://127.0.0.1:${BRIDGE_PORT}/api/status" > /dev/null 2>&1; then
        echo "[start-browser] bridge ready"; break
    fi
    sleep 0.5
done

# Clear stale singleton locks left by a previous container run.
echo "[start-browser] clearing stale profile locks..."
rm -f "$PROFILE_DIR"/Singleton* \
      "$PROFILE_DIR"/Default/Singleton* \
      "$PROFILE_DIR"/Default/.org.chromium.Chromium.* 2>/dev/null || true

if [ -x "/usr/bin/chromium" ]; then BROWSER_BIN="/usr/bin/chromium"
elif [ -x "/usr/bin/chromium-browser" ]; then BROWSER_BIN="/usr/bin/chromium-browser"
elif [ -x "/usr/bin/google-chrome-stable" ]; then BROWSER_BIN="/usr/bin/google-chrome-stable"
else BROWSER_BIN="chromium"; fi

mkdir -p "$PROFILE_DIR/Default"
PREF_FILE="$PROFILE_DIR/Default/Preferences"
if [ -f "$PREF_FILE" ]; then
    sed -i 's/"exit_type":"Crashed"/"exit_type":"Normal"/g' "$PREF_FILE" 2>/dev/null || true
    sed -i 's/"exited_cleanly":false/"exited_cleanly":true/g' "$PREF_FILE" 2>/dev/null || true
fi

# Space-separated list of webchat URLs to open on startup.
# Example: BRIDGE_URLS="https://vertexaisearch.cloud.google/.../home/cid/... https://chatgpt.com"
read -r -a TARGET_URLS <<< "$RAW_URLS"
if [ "${#TARGET_URLS[@]}" -eq 0 ]; then
    TARGET_URLS=("https://vertexaisearch.cloud.google/")
fi

echo "[start-browser] launching $BROWSER_BIN with extension (/app/chrome-extension) -> ${TARGET_URLS[*]}"
exec "$BROWSER_BIN" \
    --no-sandbox --test-type \
    --disable-dev-shm-usage --disable-gpu --disable-software-rasterizer \
    --no-first-run --no-default-browser-check --disable-fre \
    --password-store=basic --use-mock-keychain \
    --disable-component-update \
    --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding \
    --disable-session-crashed-bubble --hide-crash-restore-bubble \
    --load-extension=/app/chrome-extension \
    --disable-extensions-except=/app/chrome-extension \
    --user-data-dir="$PROFILE_DIR" \
    --window-size=1280,800 --start-maximized \
    "${TARGET_URLS[@]}"
